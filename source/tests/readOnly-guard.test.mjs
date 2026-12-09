import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  DIAGNOSTICS_LOG_PREFIX,
  NON_WRITE_METHOD_NAMES,
  READ_ONLY_BLOCKED_EVENT,
  READ_ONLY_ERROR_MESSAGE,
  READ_ONLY_STORAGE_KEY,
  WRITE_METHOD_NAMES,
  assertWritable,
  buildDiagnostics,
  cloneDiagnostics,
  enrichDiagnostics,
  formatDiagnosticsLine,
  getBlockedWrites,
  installReadOnlyGuard,
  isWriteMethodGuarded,
  listWriteMethods,
  maskSerial,
  notifyReadOnlyBlocked,
  resolveInitialReadOnly,
  summarizeArgs,
  summarizeCollections,
  toHex,
} from '../src/services/readOnlyGuard.mjs';

// keyboardService.js 依赖浏览器 SDK 且 package.json 无 "type"，无法在 node:test 里直接 import；
// 这里只读源码文本做静态交叉校验（清单本身不是由这段解析生成的，解析只用来发现拼写错误与遗漏）。
// 文件末尾的端到端用例再用 Vite ssrLoadModule 加载真正的 keyboardService.js（假 SDK）验证测试版默认只读。
const serviceSource = readFileSync(new URL('../src/services/keyboardService.js', import.meta.url), 'utf8');
const buildInfoSource = readFileSync(new URL('../src/constants/buildInfo.js', import.meta.url), 'utf8');
// 界面层接线：顶栏「只读模式」徽标 + 拦截提示（App.jsx）、只读卡片文案（SettingsTab.jsx）
const appSource = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
const settingsTabSource = readFileSync(new URL('../src/components/SettingsTab.jsx', import.meta.url), 'utf8');

/** 粗略抽出 `class KeyboardService { ... }` 的直接成员方法名（类体缩进为 2 空格）。 */
function extractClassMethodNames(source) {
  const start = source.indexOf('class KeyboardService {');
  assert.notEqual(start, -1, 'keyboardService.js 中应存在 class KeyboardService');
  const end = source.indexOf('\nexport const keyboardService', start);
  const body = source.slice(start, end === -1 ? undefined : end);
  const names = new Set();
  for (const match of body.matchAll(/^ {2}(?:async\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/gm)) {
    names.add(match[1]);
  }
  return names;
}

const serviceMethodNames = extractClassMethodNames(serviceSource);

/** 临时接管 console.warn，返回 `{ lines, result }`（lines 为每次 warn 的实参数组）。 */
async function captureWarn(fn) {
  const original = console.warn;
  const lines = [];
  console.warn = (...args) => lines.push(args);
  try {
    const result = await fn();
    return { lines, result };
  } finally {
    console.warn = original;
  }
}

/** 浏览器 CustomEvent 的最小替身：只记录 type 与 detail（Node 没有全局 dispatchEvent，事件不会真的派发）。 */
class CustomEventStub {
  constructor(type, { detail } = {}) {
    this.type = type;
    this.detail = detail;
  }
}

/** 覆盖 globalThis 上的一个属性（value 为 undefined 表示删除），返回还原函数（按原描述符还原）。 */
function overrideGlobal(name, value) {
  const prev = Object.getOwnPropertyDescriptor(globalThis, name);
  if (value === undefined) {
    if (prev) delete globalThis[name];
  } else {
    Object.defineProperty(globalThis, name, { value, writable: true, configurable: true, enumerable: false });
  }
  return () => {
    if (prev) Object.defineProperty(globalThis, name, prev);
    else delete globalThis[name];
  };
}

/** 临时覆盖 globalThis 上的若干属性（undefined 表示删除），fn 结束后还原；用于模拟浏览器的 dispatchEvent / CustomEvent / location / localStorage。 */
async function withGlobals(overrides, fn) {
  const restores = Object.entries(overrides).map(([name, value]) => overrideGlobal(name, value));
  try {
    return await fn();
  } finally {
    for (const restore of restores.reverse()) restore();
  }
}

class FakeService {
  constructor() {
    this.readOnly = false;
    this.calls = [];
    this.deviceWrites = [];
  }

  // 清单内（async）：应被守卫
  async setKeycode(payload) {
    this.calls.push(['setKeycode', payload]);
    this.deviceWrites.push(payload);
    return 'written';
  }

  async paramSave(type) {
    this.calls.push(['paramSave', type]);
    this.deviceWrites.push(type);
    return 'saved';
  }

  // 清单内（同步）：验证同步方法的返回约定
  finishCalibration() {
    this.calls.push(['finishCalibration']);
    this.deviceWrites.push('calibrationEnd');
    return true;
  }

  // 清单外：只读 / 连接类，任何时候都不受影响
  async getPerformance(row, col) {
    this.calls.push(['getPerformance', row, col]);
    return { row, col };
  }

  async autoConnect() {
    this.calls.push(['autoConnect']);
    return true;
  }
}

test('write list is an explicit, frozen, de-duplicated list of real KeyboardService methods', () => {
  assert.ok(Object.isFrozen(WRITE_METHOD_NAMES));
  assert.equal(new Set(WRITE_METHOD_NAMES).size, WRITE_METHOD_NAMES.length, '清单不应有重复项');
  assert.ok(WRITE_METHOD_NAMES.length >= 30);

  for (const name of [...WRITE_METHOD_NAMES, ...NON_WRITE_METHOD_NAMES]) {
    assert.ok(serviceMethodNames.has(name), `清单里的 ${name} 必须是 KeyboardService 上真实存在的方法（方法被改名/删除后请同步清单）`);
  }
  assert.deepEqual(
    WRITE_METHOD_NAMES.filter((name) => NON_WRITE_METHOD_NAMES.includes(name)),
    [],
    '写方法清单与不拦清单不得重叠',
  );
  // listWriteMethods() 返回副本，改动副本不影响清单
  const copy = listWriteMethods();
  assert.deepEqual(copy, [...WRITE_METHOD_NAMES]);
  copy.push('bogus');
  assert.equal(listWriteMethods().includes('bogus'), false);
});

test('every write-looking method on the service is classified (tripwire for newly added methods)', () => {
  const WRITE_PREFIXES = ['set', 'write', 'clear', 'save', 'calib', 'reset', 'param', 'restore', 'apply', 'emergency', 'start', 'finish', 'force'];
  // setReadOnly 只改本地开关与 localStorage，不触达设备
  const EXEMPT = new Set(['setReadOnly']);
  const unclassified = [...serviceMethodNames].filter(
    (name) => WRITE_PREFIXES.some((prefix) => name.startsWith(prefix)) && !WRITE_METHOD_NAMES.includes(name) && !EXEMPT.has(name),
  );
  assert.deepEqual(unclassified, [], `新增的疑似写方法未归类: ${unclassified.join(', ')}（确认后加入 WRITE_METHOD_NAMES 或 EXEMPT）`);
});

test('no read-only / connection method is guarded', () => {
  const readOnlyNames = [
    'getPerformance', 'getKeyMatrix', 'getHigherKey', 'getMacroAllData', 'getUSBModeStatus',
    'readAllPerformance', 'loadAllHigherKeys', 'isDoubleLighting',
    'autoConnect', 'initSDK', 'requestPermission', 'listAuthorizedDevices', 'switchDevice', 'closeDevice',
    'subscribe', 'emitChange',
  ];
  for (const name of readOnlyNames) {
    assert.ok(serviceMethodNames.has(name), `${name} 应是 service 方法`);
    assert.equal(WRITE_METHOD_NAMES.includes(name), false, `${name} 是只读/连接方法，不得被拦`);
    assert.ok(NON_WRITE_METHOD_NAMES.includes(name), `${name} 应记录在「已确认不拦」清单`);
  }
  for (const name of WRITE_METHOD_NAMES) {
    assert.equal(/^(get|is|list|read|load|analyze|subscribe|init|auto|request|emit|switch)/.test(name), false, `${name} 看起来是只读方法`);
  }
});

test('keyboardService.js wires the guard: installs it in the constructor and broadcasts readOnly', () => {
  assert.match(serviceSource, /import \{[\s\S]*installReadOnlyGuard[\s\S]*\} from '\.\/readOnlyGuard\.mjs';/);
  assert.match(serviceSource, /^ {4}installReadOnlyGuard\(this\);/m, '构造函数内应安装守卫');
  assert.match(serviceSource, /readOnly: this\.readOnly === true,/, 'emitChange 的 state 里应包含 readOnly');
  assert.match(serviceSource, /this\._recordDiagnostics\(this\.device\);/, '连接成功处应记录诊断');
  assert.ok(serviceSource.includes(DIAGNOSTICS_LOG_PREFIX), '诊断日志应使用统一前缀');
  // 后台回读只允许补全「本次连接」捕获的快照对象（令牌校验），不得直接拿 this.lastDiagnostics 补全
  assert.match(
    serviceSource,
    /const diagnostics = this\._recordDiagnostics\(this\.device\);\s*\n\s*const connectionToken = this\._connectionToken;/,
    '后台回读闭包应捕获本次连接的快照引用与会话令牌',
  );
  assert.match(serviceSource, /this\._isCurrentConnection\(connectionToken\)/, '回读前应校验会话令牌');
  assert.equal(/enrichDiagnostics\(this\.lastDiagnostics/.test(serviceSource), false, '期间可能已切换设备，不得直接补全 this.lastDiagnostics');
  assert.equal(/console\.log\('[^']*SN 码:',\s*this\.deviceInfo\)/.test(serviceSource), false, '日志不得整体打印 this.deviceInfo（含 SN 原文）');
  // 三条诊断日志（连接 / 回读完成 / 回读中断）都经 logDiagnostics 输出：对象行 + 单行 JSON 行（Electron 日志文件只给文本）
  assert.match(serviceSource, /function logDiagnostics\(label, diagnostics\) \{[\s\S]*formatDiagnosticsLine\(diagnostics\)/);
  assert.match(serviceSource, /logDiagnostics\('连接', this\.lastDiagnostics\);/);
  assert.match(serviceSource, /logDiagnostics\('回读完成', diagnostics\);/);
  assert.match(serviceSource, /logDiagnostics\('回读中断', diagnostics\);/);
  assert.equal(/console\.log\(DIAGNOSTICS_LOG_PREFIX, (?!label|diagnostics\)|formatDiagnosticsLine)/.test(serviceSource), false, '不得绕过 logDiagnostics 直接打印诊断对象');
});

test('keyboardService.js defaults read-only to the fork test-build flag (wiring)', () => {
  assert.match(serviceSource, /import \{ FORK_TEST_BUILD \} from '\.\.\/constants\/buildInfo\.js';/, '构造函数应从 buildInfo.js 取 FORK_TEST_BUILD');
  assert.match(
    serviceSource,
    /this\.readOnly = resolveInitialReadOnly\(\{[\s\S]*?defaultReadOnly: FORK_TEST_BUILD,[\s\S]*?\}\);/,
    'resolveInitialReadOnly 应传入 defaultReadOnly: FORK_TEST_BUILD（测试版默认只读，官方口味默认关闭）',
  );
  // package.json 的 buildFlavor 就是 nexus61x-test：本仓库里 FORK_TEST_BUILD 为 true，下面的端到端用例据此断言默认只读
  assert.match(buildInfoSource, /export const FORK_TEST_BUILD = true;/);
});

test('App.jsx surfaces read-only state on every page: header badge (click → settings tab) + throttled blocked-write toast', () => {
  assert.match(appSource, /import \{ READ_ONLY_BLOCKED_EVENT \} from '\.\/services\/readOnlyGuard\.mjs';/);
  assert.match(appSource, /import \{[\s\S]*?\bLock\b[\s\S]*?\} from 'lucide-react';/, '顶栏徽标用 Lock 图标');
  assert.match(appSource, /const \[readOnly, setReadOnly\] = useState\(\(\) => keyboardService\.readOnly === true\);/, '初值直接读 keyboardService.readOnly');
  assert.match(appSource, /setIsConnected\(state\.connected\);\s*\r?\n\s*setReadOnly\(state\.readOnly === true\);/, 'subscribe 回调应用 state.readOnly 更新徽标');
  assert.match(appSource, /READ_ONLY_BLOCKED_TOAST_INTERVAL_MS = 2500;/, '2.5 秒内最多一条');
  assert.match(appSource, /addToast\(\{ message: READ_ONLY_BLOCKED_TOAST_MESSAGE, type: 'info'/, '拦截提示为 info toast');
  assert.match(appSource, /只读模式：已阻止写入。确认设备无误后可在「其他设置 → 只读模式」关闭/, '提示里说明关闭入口');
  assert.match(
    appSource,
    /window\.addEventListener\(READ_ONLY_BLOCKED_EVENT, handleReadOnlyBlocked\);[\s\S]*?return \(\) => window\.removeEventListener\(READ_ONLY_BLOCKED_EVENT, handleReadOnlyBlocked\);/,
    '监听必须在卸载时移除',
  );
  assert.match(
    appSource,
    /\{readOnly && \(\s*<button[\s\S]*?setCurrentView\('device'\);\s*\r?\n\s*handleTabChange\('settings'\);[\s\S]*?<span className="whitespace-nowrap">只读模式<\/span>/,
    '顶栏徽标只在只读时显示，点击切到设备视图的「其他设置」页',
  );
});

test('SettingsTab read-only card copy matches the test-build default (default on; ?readonly=0 turns it off)', () => {
  assert.match(settingsTabSource, /import \{ FORK_TEST_BUILD \} from '\.\.\/constants\/buildInfo';/);
  assert.match(settingsTabSource, /'NEXUS61X 测试版默认开启，确认设备识别无误后再关闭。'/);
  assert.match(settingsTabSource, /'首次接入新机型时建议先开启，核对诊断信息无误后再关闭。'/, '官方口味保留原文案');
  assert.match(settingsTabSource, /\?readonly=1<\/code> \/ <code[^>]*>\?readonly=0<\/code> 强制开启 \/ 关闭/);
  // 开关与三个维护按钮仍以 readOnly 为准
  assert.match(settingsTabSource, /checked=\{readOnly\}/);
  assert.match(settingsTabSource, /disabled=\{isRecovering \|\| readOnly\}/);
  assert.match(settingsTabSource, /disabled=\{isRestoring \|\| readOnly\}/);
  assert.match(settingsTabSource, /disabled=\{isRestarting \|\| readOnly\}/);
});

test('guard passes through to the original methods when readOnly is off', async () => {
  const service = installReadOnlyGuard(new FakeService());
  assert.equal(service.readOnly, false);

  assert.equal(await service.setKeycode({ row: 1, col: 0, keycode: 4 }), 'written');
  assert.equal(await service.paramSave('Performance'), 'saved');
  assert.equal(service.finishCalibration(), true);
  assert.deepEqual(await service.getPerformance(1, 0), { row: 1, col: 0 });
  assert.equal(await service.autoConnect(), true);
  assert.deepEqual(service.deviceWrites, [{ row: 1, col: 0, keycode: 4 }, 'Performance', 'calibrationEnd']);
});

test('guard blocks listed methods with zero device calls and false, while unlisted methods keep working', async () => {
  const service = installReadOnlyGuard(new FakeService());
  service.readOnly = true;

  const { lines: blocked } = await captureWarn(async () => {
    const keycodeResult = service.setKeycode({ layer: 0, row: 1, col: 0, keycode: 4 });
    assert.equal(typeof keycodeResult.then, 'function', 'async 原方法被拦时仍应返回 Promise（调用方常用 .then/.catch）');
    assert.equal(await keycodeResult, false);

    const saveResult = service.paramSave('HigherKey');
    assert.equal(typeof saveResult.then, 'function');
    assert.equal(await saveResult, false);

    const syncResult = service.finishCalibration();
    assert.equal(syncResult instanceof Promise, false, '同步原方法被拦时同步返回 false');
    assert.equal(syncResult, false);

    assert.deepEqual(await service.getPerformance(1, 0), { row: 1, col: 0 }, '清单外只读方法照常');
    assert.equal(await service.autoConnect(), true, '清单外连接方法照常');
  });

  assert.deepEqual(service.deviceWrites, [], '只读模式下不得有任何设备写入');
  assert.deepEqual(service.calls, [['getPerformance', 1, 0], ['autoConnect']], '清单内方法零调用');

  assert.equal(blocked.length, 3);
  // console.warn('[ReadOnly] 已阻止写入:', 方法名, 参数摘要)
  assert.deepEqual(blocked[0], ['[ReadOnly] 已阻止写入:', 'setKeycode', '{layer,row,col,keycode}']);
  assert.deepEqual(blocked[1], ['[ReadOnly] 已阻止写入:', 'paramSave', '"HigherKey"']);
  assert.deepEqual(blocked[2], ['[ReadOnly] 已阻止写入:', 'finishCalibration', '']);

  // 拦截统计
  assert.deepEqual(getBlockedWrites(service), { total: 3, byMethod: { setKeycode: 1, paramSave: 1, finishCalibration: 1 } });

  // 关闭只读后立即恢复
  service.readOnly = false;
  assert.equal(await service.paramSave('Lighting'), 'saved');
  assert.deepEqual(service.deviceWrites, ['Lighting']);
});

test('installing the guard twice is idempotent (no double wrapping)', async () => {
  const service = new FakeService();
  installReadOnlyGuard(service);
  const firstWrapper = service.setKeycode;
  const firstOriginal = Object.getPrototypeOf(service).setKeycode;

  installReadOnlyGuard(service);
  installReadOnlyGuard(service);
  assert.equal(service.setKeycode, firstWrapper, '重复安装不得替换包装函数');
  assert.ok(!Object.prototype.hasOwnProperty.call(service, 'getPerformance'), '清单外方法不应被碰');
  assert.equal(isWriteMethodGuarded(service, 'setKeycode'), true);
  assert.equal(isWriteMethodGuarded(service, 'getPerformance'), false);

  assert.equal(await service.setKeycode({ row: 3, col: 4 }), 'written');
  assert.deepEqual(service.calls, [['setKeycode', { row: 3, col: 4 }]], '原方法只被调用一次');
  assert.equal(firstOriginal, FakeService.prototype.setKeycode);

  // 清单里存在但该实例上没有的方法：记录为缺失，不抛错
  assert.equal(isWriteMethodGuarded(service, 'restoreFactory'), false);
});

test('installReadOnlyGuard picks up a listed method that appears only after the first install', async () => {
  const service = new FakeService();
  installReadOnlyGuard(service);
  service.restoreFactory = async () => 'restored';
  installReadOnlyGuard(service);

  service.readOnly = true;
  const { lines, result } = await captureWarn(() => service.restoreFactory('All'));
  assert.equal(result, false);
  assert.equal(lines.length, 1);
  assert.deepEqual(lines[0], ['[ReadOnly] 已阻止写入:', 'restoreFactory', '"All"']);
});

test('installReadOnlyGuard rejects a non-object target', () => {
  assert.throws(() => installReadOnlyGuard(null), TypeError);
  assert.throws(() => installReadOnlyGuard(undefined), TypeError);
});

test('assertWritable returns true when writable and throws the contract error when read-only', () => {
  assert.equal(assertWritable(false), true);
  assert.equal(assertWritable(undefined), true);
  assert.throws(() => assertWritable(true), (err) => err instanceof Error && err.message === READ_ONLY_ERROR_MESSAGE);
});

test('readOnly initial value: URL param wins, then localStorage, default false', () => {
  const storage = (value) => ({ getItem: (key) => (key === READ_ONLY_STORAGE_KEY ? value : null) });

  assert.equal(resolveInitialReadOnly(), false);
  assert.equal(resolveInitialReadOnly({ search: '', storage: storage(null) }), false);
  assert.equal(resolveInitialReadOnly({ search: '?readonly=1', storage: storage('0') }), true);
  assert.equal(resolveInitialReadOnly({ search: '?theme=dark&readonly=true', storage: null }), true);
  assert.equal(resolveInitialReadOnly({ search: '?readonly=TRUE', storage: storage('0') }), true);
  assert.equal(resolveInitialReadOnly({ search: '?readonly=0', storage: storage('1') }), false, '显式 0 覆盖已持久化的开启状态');
  assert.equal(resolveInitialReadOnly({ search: '?readonly=false', storage: storage('1') }), false);
  assert.equal(resolveInitialReadOnly({ search: '?readonly=abc', storage: storage('1') }), true, '无法识别的 URL 值回落 localStorage');
  assert.equal(resolveInitialReadOnly({ search: '', storage: storage('1') }), true);
  assert.equal(resolveInitialReadOnly({ search: '', storage: storage('true') }), true);
  assert.equal(resolveInitialReadOnly({ search: '', storage: storage('0') }), false);
  assert.equal(resolveInitialReadOnly({ search: '', storage: storage('garbage') }), false);
  // localStorage 抛错（隐私模式）不应影响启动
  assert.equal(resolveInitialReadOnly({ search: '?readonly=1', storage: { getItem() { throw new Error('denied'); } } }), true);
  assert.equal(resolveInitialReadOnly({ storage: { getItem() { throw new Error('denied'); } } }), false);
});

test('readOnly initial value: defaultReadOnly (NEXUS61X test build) applies only when neither URL nor localStorage decides', () => {
  const storage = (value) => ({ getItem: (key) => (key === READ_ONLY_STORAGE_KEY ? value : null) });

  // 测试版：没有任何显式设置 → 默认开启
  assert.equal(resolveInitialReadOnly({ defaultReadOnly: true }), true);
  assert.equal(resolveInitialReadOnly({ search: '', storage: storage(null), defaultReadOnly: true }), true);
  // URL 显式 0 / false 可关闭（优先于默认值）
  assert.equal(resolveInitialReadOnly({ search: '?readonly=0', storage: null, defaultReadOnly: true }), false);
  assert.equal(resolveInitialReadOnly({ search: '?readonly=false', storage: storage(null), defaultReadOnly: true }), false);
  // 已存储的 0 / false 可关闭；已存储的 1 保持开启
  assert.equal(resolveInitialReadOnly({ search: '', storage: storage('0'), defaultReadOnly: true }), false);
  assert.equal(resolveInitialReadOnly({ search: '', storage: storage('false'), defaultReadOnly: true }), false);
  assert.equal(resolveInitialReadOnly({ search: '', storage: storage('1'), defaultReadOnly: true }), true);
  // 无法识别的 URL / 存储值都回落到默认值
  assert.equal(resolveInitialReadOnly({ search: '?readonly=abc', storage: storage('garbage'), defaultReadOnly: true }), true);
  // URL 优先级仍然最高：显式 1 可以覆盖「默认关闭」
  assert.equal(resolveInitialReadOnly({ search: '?readonly=1', storage: storage('0'), defaultReadOnly: false }), true);
  // localStorage 抛错时同样回落默认值
  assert.equal(resolveInitialReadOnly({ storage: { getItem() { throw new Error('denied'); } }, defaultReadOnly: true }), true);
  // 默认参数仍是 false（向后兼容），且只有布尔 true 才算开启
  assert.equal(resolveInitialReadOnly(), false);
  assert.equal(resolveInitialReadOnly({ defaultReadOnly: false }), false);
  assert.equal(resolveInitialReadOnly({ defaultReadOnly: undefined }), false);
  assert.equal(resolveInitialReadOnly({ defaultReadOnly: 'yes' }), false, '非布尔真值不当作开启');
  assert.equal(resolveInitialReadOnly({ defaultReadOnly: 1 }), false);
});

test('notifyReadOnlyBlocked dispatches sparklink:readonly-blocked only with dispatchEvent + CustomEvent and never throws', async () => {
  // 纯 Node：没有全局 dispatchEvent → 不派发、不抛错
  await withGlobals({ dispatchEvent: undefined }, async () => {
    assert.equal(notifyReadOnlyBlocked('setKeycode'), false);
  });
  // 只有 dispatchEvent、没有 CustomEvent → 不派发
  await withGlobals({ CustomEvent: undefined }, async () => {
    const dispatched = [];
    await withGlobals({ dispatchEvent: (event) => { dispatched.push(event); return true; } }, async () => {
      assert.equal(notifyReadOnlyBlocked('setKeycode'), false);
    });
    assert.deepEqual(dispatched, []);
  });
  // 两者都有（浏览器 / Electron 渲染进程）→ 派发一次，type 与 detail.method 正确
  await withGlobals({ CustomEvent: CustomEventStub }, async () => {
    const dispatched = [];
    await withGlobals({ dispatchEvent: (event) => { dispatched.push(event); return true; } }, async () => {
      assert.equal(notifyReadOnlyBlocked('paramSave'), true);
      assert.equal(notifyReadOnlyBlocked('setKeycode'), true);
    });
    assert.deepEqual(dispatched.map((e) => [e.type, e.detail]), [
      [READ_ONLY_BLOCKED_EVENT, { method: 'paramSave' }],
      [READ_ONLY_BLOCKED_EVENT, { method: 'setKeycode' }],
    ]);
  });
  // dispatchEvent 抛错 → 吞掉并返回 false（提示失败不得影响拦截本身）
  await withGlobals({ CustomEvent: CustomEventStub }, async () => {
    await withGlobals({ dispatchEvent: () => { throw new Error('listener exploded'); } }, async () => {
      assert.equal(notifyReadOnlyBlocked('setKeycode'), false);
    });
  });
});

test('guard dispatches sparklink:readonly-blocked (detail.method) once per blocked write and never when writable', async () => {
  const service = installReadOnlyGuard(new FakeService());
  const events = await withGlobals({ CustomEvent: CustomEventStub }, async () => {
    const dispatched = [];
    await withGlobals({ dispatchEvent: (event) => { dispatched.push(event); return true; } }, async () => {
      // 未只读：写方法放行，不派发任何事件
      await service.setKeycode({ row: 1, col: 0, keycode: 4 });
      service.finishCalibration();
      await service.getPerformance(1, 0);
      assert.equal(dispatched.length, 0);

      service.readOnly = true;
      await captureWarn(async () => {
        await service.setKeycode({ row: 1, col: 0, keycode: 4 });
        await service.paramSave('HigherKey');
        service.finishCalibration();
        await service.getPerformance(1, 0); // 清单外只读方法：不受影响，也不派发
        await service.autoConnect(); // 清单外连接方法：同上
      });
      // 每次拦截恰好一条，带被拦截的方法名
      assert.deepEqual(dispatched.map((e) => [e.type, e.detail]), [
        [READ_ONLY_BLOCKED_EVENT, { method: 'setKeycode' }],
        [READ_ONLY_BLOCKED_EVENT, { method: 'paramSave' }],
        [READ_ONLY_BLOCKED_EVENT, { method: 'finishCalibration' }],
      ]);

      // 关闭只读后：恢复放行，不再派发
      service.readOnly = false;
      await service.paramSave('Lighting');
      assert.equal(dispatched.length, 3);
    });
    return dispatched;
  });
  assert.equal(events.length, 3);
});

test('diagnostics mask the serial number and keep only usagePage/usage of HID collections', () => {
  assert.equal(maskSerial('ABCDEFGH'), '****EFGH');
  assert.equal(maskSerial('AB12'), '****');
  assert.equal(maskSerial('AB'), '****');
  assert.equal(maskSerial(''), null);
  assert.equal(maskSerial(null), null);
  assert.equal(maskSerial('  SN-00001234\0 '), '****1234');

  assert.equal(toHex(0x1ca6), '0x1CA6');
  assert.equal(toHex(0x6a07), '0x6A07');
  assert.equal(toHex(undefined), null);
  assert.equal(toHex(-1), null);

  const collections = [
    { usagePage: 0xffb0, usage: 1, reportIds: [0], children: [] },
    { children: [{ usagePage: 1, usage: 6 }] },
    { usagePage: 0xff00 },
  ];
  assert.deepEqual(summarizeCollections(collections), [
    { usagePage: 0xffb0, usagePageHex: '0xFFB0', usage: 1 },
    { usagePage: 1, usagePageHex: '0x0001', usage: 6 },
    { usagePage: 0xff00, usagePageHex: '0xFF00', usage: null },
  ]);
  assert.deepEqual(summarizeCollections(undefined), []);

  const diagnostics = buildDiagnostics({
    device: { vendorId: 0x1ca6, productId: 0x6a07, productName: 'Nexus 61X\0', serialNumber: 'SN-00001234', collections },
    profile: { id: 'nexus61x', name: 'Nexus 61X 磁轴键盘', shortName: 'Nexus61X' },
    readOnly: true,
    capturedAt: '2026-12-09T00:00:00.000Z',
  });
  assert.deepEqual(diagnostics, {
    capturedAt: '2026-12-09T00:00:00.000Z',
    connectionSeq: null,
    readOnly: true,
    vendorId: 0x1ca6,
    vendorIdHex: '0x1CA6',
    productId: 0x6a07,
    productIdHex: '0x6A07',
    productName: 'Nexus 61X',
    snMasked: '****1234',
    collections: [
      { usagePage: 0xffb0, usagePageHex: '0xFFB0', usage: 1 },
      { usagePage: 1, usagePageHex: '0x0001', usage: 6 },
      { usagePage: 0xff00, usagePageHex: '0xFF00', usage: null },
    ],
    appVersion: null,
    profile: { id: 'nexus61x', name: 'Nexus 61X 磁轴键盘' },
    matrixKeyCount: null,
    readback: 'pending',
  });
  assert.equal(JSON.stringify(diagnostics).includes('SN-00001234'), false, '诊断对象不得含 SN 原文');
  assert.equal(JSON.stringify(diagnostics).includes('reportIds'), false, '诊断对象不得含 collection 的其它字段');

  // 序列号优先取显式入参，其次设备句柄
  assert.equal(buildDiagnostics({ device: { serialNumber: 'AAAA1111' } }).snMasked, '****1111');
  assert.equal(buildDiagnostics({ device: { serialNumber: 'AAAA1111' }, serialNumber: 'BBBB2222' }).snMasked, '****2222');

  // 日志文件用的单行 JSON（Electron console-message 只给文本）：可被 JSON.parse 还原，且不含 SN 原文
  const line = formatDiagnosticsLine(diagnostics);
  assert.equal(/\r|\n/.test(line), false, '必须是单行');
  assert.deepEqual(JSON.parse(line), diagnostics);
  assert.equal(line.includes('SN-00001234'), false);
  assert.equal(JSON.parse(line).snMasked, '****1234');
});

test('diagnostics enrichment updates the same object and cloneDiagnostics returns an independent copy', () => {
  const diagnostics = buildDiagnostics({ device: { vendorId: 1, productId: 2 } });
  const enriched = enrichDiagnostics(diagnostics, { appVersion: '0.0.6.0', matrixKeyCount: 61, readback: 'done' });
  assert.equal(enriched, diagnostics, '原地更新，控制台里保持同一对象引用');
  assert.equal(diagnostics.appVersion, '0.0.6.0');
  assert.equal(diagnostics.matrixKeyCount, 61);
  assert.equal(diagnostics.readback, 'done');
  assert.ok(typeof diagnostics.readbackAt === 'string');
  assert.equal(enrichDiagnostics(null, { a: 1 }), null);

  const copy = cloneDiagnostics(diagnostics);
  assert.deepEqual(copy, diagnostics);
  assert.notEqual(copy, diagnostics);
  assert.notEqual(copy.profile, diagnostics.profile);
  copy.profile.id = 'tampered';
  copy.collections.push('x');
  assert.equal(diagnostics.profile.id, null);
  assert.deepEqual(diagnostics.collections, []);
  assert.equal(cloneDiagnostics(null), null);
});

test('summarizeArgs describes argument shapes without dumping large payloads', () => {
  assert.equal(summarizeArgs([]), '');
  assert.equal(summarizeArgs(['HigherKey', 3, true, null, undefined]), '"HigherKey", 3, true, null, undefined');
  assert.equal(summarizeArgs([{ layer: 0, row: 1, col: 0, keycode: 4 }]), '{layer,row,col,keycode}');
  assert.equal(summarizeArgs([[1, 2, 3]]), 'Array(3)');
  assert.equal(summarizeArgs([new Uint8Array(64)]), 'Uint8Array(64)');
  assert.equal(summarizeArgs(['x'.repeat(100)]), JSON.stringify(`${'x'.repeat(24)}…`));
  const long = summarizeArgs(Array.from({ length: 40 }, () => ({ a: 1 })));
  assert.ok(long.length <= 121 && long.endsWith('…'), `超长摘要应被截断: ${long.length}`);
});

// ─────────────────────────────────────────────────────────────────────────────
// 端到端：真正的 keyboardService.js（Vite SSR + 假 SDK）—— NEXUS61X 测试版默认只读
// ─────────────────────────────────────────────────────────────────────────────
// 构造函数只在模块求值时跑一次，每个初值场景都需要一份新的模块实例：各自起一个独立的 Vite server
// （middlewareMode：不监听端口、不开 HMR / 文件监听），ssrLoadModule 后立即关闭。
// 构造函数读取的 location.search / localStorage 在模块求值前临时注入 globalThis，求值后立刻还原。
// Vite 8 会把能 node-resolve 的裸包名先外部化（原生 import 真包），假 SDK 必须配合 resolve.noExternal
// 才真正生效——测试进程绝不触碰 HID 设备。
const SOURCE_ROOT = fileURLToPath(new URL('..', import.meta.url));
// 假 SDK：只在内存里存在，autoConnect() 会得到空设备列表并返回 false——测试进程绝不触碰 HID 设备
const STUB_MODULES = {
  '@sparklinkplayjoy/sdk-keyboard-v2': 'export default class KeyboardSDK { constructor(config) { this.configs = config; } on() {} async getDevices() { return []; } async closeDevice() {} }',
};
// Vite 8 的 SSR import analysis 会先把能 node-resolve 到 node_modules 的裸包名直接外部化（原生 import 真包），
// 根本不会经过插件的 resolveId；必须用 noExternal 把这些裸包名拉回插件解析链，stub 才真正生效
const BARE_STUBS = Object.keys(STUB_MODULES);
const stubPlugin = {
  name: 'readonly-guard-test-stubs',
  enforce: 'pre',
  resolveId(source) {
    if (source in STUB_MODULES) return `\0stub:${source}`;
    return null;
  },
  load(id) {
    if (id.startsWith('\0stub:')) return STUB_MODULES[id.slice('\0stub:'.length)];
    return null;
  },
};

const storageStub = (stored, writes = []) => ({
  getItem: (key) => (key === READ_ONLY_STORAGE_KEY ? stored : null),
  setItem: (key, value) => writes.push([key, value]),
});

/**
 * 用全新的 Vite server 加载一份新的 keyboardService.js 模块实例（构造函数以给定的 location.search / localStorage 求值）。
 * 注入的全局保持到调用方执行完 `restore()` 为止（setReadOnly 在调用时才读写 localStorage）。
 * Vite 不可用时把测试标记为 skip 并返回 null。
 */
async function loadFreshKeyboardService(t, { search = null, storage = null } = {}) {
  let server;
  try {
    const vite = await import('vite');
    server = await vite.createServer({
      root: SOURCE_ROOT,
      configFile: false,
      logLevel: 'error',
      // 不监听端口、不开 HMR / WebSocket / 文件监听：纯内存转换（ws: false 避免并行测试文件争抢 HMR 端口）
      server: { middlewareMode: true, hmr: false, ws: false, watch: null },
      appType: 'custom',
      optimizeDeps: { noDiscovery: true },
      css: { postcss: { plugins: [] } },
      resolve: { noExternal: BARE_STUBS },
      plugins: [stubPlugin],
    });
  } catch (err) {
    t.skip(`Vite SSR unavailable in this environment: ${err?.message ?? err}`);
    return null;
  }
  const restores = [];
  const restoreGlobals = () => {
    for (const restore of restores.reverse()) restore();
  };
  try {
    if (search !== null) restores.push(overrideGlobal('location', { search }));
    if (storage !== null) restores.push(overrideGlobal('localStorage', storage));
    const mod = await server.ssrLoadModule('/src/services/keyboardService.js');
    const buildInfo = await server.ssrLoadModule('/src/constants/buildInfo.js');
    // 与 keyboardService.js 共用同一份模块实例（同一个 GUARD_STATE WeakMap），拦截统计才读得到
    const guard = await server.ssrLoadModule('/src/services/readOnlyGuard.mjs');
    return { keyboardService: mod.keyboardService, buildInfo, guard, restore: restoreGlobals };
  } catch (err) {
    restoreGlobals();
    throw err;
  } finally {
    await server.close();
  }
}

/** 测试期间接管 console.log / warn / debug（服务会打很多日志）：同步返回收集器，warn 行收在 `warns` 里，用完 `restore()`。 */
function installConsoleCapture() {
  const originals = { log: console.log, warn: console.warn, debug: console.debug };
  const warns = [];
  Object.assign(console, {
    log: () => {},
    warn: (...args) => warns.push(args),
    debug: () => {},
  });
  return {
    warns,
    restore: () => Object.assign(console, originals),
  };
}

test('end-to-end: in the nexus61x test build the real keyboardService starts read-only, blocks writes, and the toggle persists', async (t) => {
  const writes = [];
  const loaded = await loadFreshKeyboardService(t, { storage: storageStub(null, writes) });
  if (!loaded) return;
  const { keyboardService, buildInfo, guard, restore } = loaded;
  assert.equal(buildInfo.FORK_TEST_BUILD, true, 'precondition: 本仓库 buildFlavor = nexus61x-test');

  const states = [];
  const unsubscribe = keyboardService.subscribe((state) => states.push(state.readOnly));
  const consoleCapture = installConsoleCapture();
  try {
    const { warns } = consoleCapture;
    // 未显式设置（无 URL 参数、localStorage 里也没有）→ 测试版默认只读
    assert.equal(keyboardService.readOnly, true, '测试版口味下默认 readOnly === true');
    assert.equal(guard.isWriteMethodGuarded(keyboardService, 'setKeycode'), true, '守卫在构造时已安装（同一模块实例的 GUARD_STATE）');

    // 广播里带 readOnly: true
    keyboardService.emitChange();
    assert.equal(states.at(-1), true);

    // 写方法被拦：返回 false（async 仍是 Promise<false>）、计入拦截统计、一条 console.warn
    const keycodeResult = keyboardService.setKeycode({ layer: 0, row: 1, col: 0, keycode: 4 });
    assert.equal(typeof keycodeResult.then, 'function');
    assert.equal(await keycodeResult, false);
    assert.equal(await keyboardService.paramSave('HigherKey'), false);
    assert.deepEqual(guard.getBlockedWrites(keyboardService), { total: 2, byMethod: { setKeycode: 1, paramSave: 1 } });
    assert.deepEqual(
      warns.filter((args) => args[0] === '[ReadOnly] 已阻止写入:').map((args) => args[1]),
      ['setKeycode', 'paramSave'],
    );
    // 清单外的只读 / 连接方法照常（未连接时返回 null / false），不计入拦截
    assert.equal(await keyboardService.getPerformance(1, 0), null);
    assert.equal(await keyboardService.autoConnect(), false);
    assert.deepEqual(guard.getBlockedWrites(keyboardService), { total: 2, byMethod: { setKeycode: 1, paramSave: 1 } });
    // 绕过 service 直接写设备的模块用的契约：只读时抛错
    assert.throws(() => keyboardService.assertWritable(), (err) => err.message === READ_ONLY_ERROR_MESSAGE);

    // 设置页开关：关闭 → 立即生效、持久化 '0'、广播 readOnly: false
    assert.equal(keyboardService.setReadOnly(false), false);
    assert.equal(keyboardService.readOnly, false);
    assert.deepEqual(writes, [[READ_ONLY_STORAGE_KEY, '0']]);
    assert.equal(states.at(-1), false);
    assert.equal(keyboardService.assertWritable(), true);
    // 关闭后写方法放行（未连接设备时 SDK 方法不会被调用，但也不再计入拦截）
    await keyboardService.setKeycode({ layer: 0, row: 1, col: 0, keycode: 4 });
    assert.deepEqual(guard.getBlockedWrites(keyboardService), { total: 2, byMethod: { setKeycode: 1, paramSave: 1 } });

    // 重新开启 → 持久化 '1'
    assert.equal(keyboardService.setReadOnly(true), true);
    assert.equal(keyboardService.readOnly, true);
    assert.deepEqual(writes.at(-1), [READ_ONLY_STORAGE_KEY, '1']);
    assert.equal(states.at(-1), true);
  } finally {
    consoleCapture.restore();
    unsubscribe();
    restore();
  }
});

test('end-to-end: ?readonly=0 turns read-only off for the real keyboardService even in the test build', async (t) => {
  const loaded = await loadFreshKeyboardService(t, { search: '?readonly=0', storage: storageStub(null) });
  if (!loaded) return;
  const { keyboardService, buildInfo, guard, restore } = loaded;
  assert.equal(buildInfo.FORK_TEST_BUILD, true, 'precondition: 本仓库 buildFlavor = nexus61x-test');
  const consoleCapture = installConsoleCapture();
  try {
    assert.equal(keyboardService.readOnly, false, 'URL 显式 0 覆盖测试版默认值');
    assert.equal(keyboardService.assertWritable(), true);
    await keyboardService.paramSave('HigherKey');
    assert.deepEqual(guard.getBlockedWrites(keyboardService), { total: 0, byMethod: {} }, '未只读：不拦截');

    // 开关仍然可以重新打开
    assert.equal(keyboardService.setReadOnly(true), true);
    assert.equal(await keyboardService.paramSave('HigherKey'), false);
    assert.deepEqual(guard.getBlockedWrites(keyboardService), { total: 1, byMethod: { paramSave: 1 } });
  } finally {
    consoleCapture.restore();
    restore();
  }
});

test('end-to-end: a stored 0 (user turned read-only off before) keeps the real keyboardService writable after restart', async (t) => {
  const loaded = await loadFreshKeyboardService(t, { storage: storageStub('0') });
  if (!loaded) return;
  const { keyboardService, guard, restore } = loaded;
  const consoleCapture = installConsoleCapture();
  try {
    assert.equal(keyboardService.readOnly, false, '已存储的 0 优先于测试版默认值');
    await keyboardService.setKeycode({ layer: 0, row: 1, col: 0, keycode: 4 });
    assert.deepEqual(guard.getBlockedWrites(keyboardService), { total: 0, byMethod: {} });
  } finally {
    consoleCapture.restore();
    restore();
  }
});
