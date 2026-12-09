// 连接诊断快照回归（INT-2）
//
// 背景：autoConnect 的后台回读是异步的，期间用户可能拔出键盘或切到另一台设备。旧实现直接拿
// 「当时」的 this.lastDiagnostics / this.deviceInfo / this.deviceProfile 补全，于是旧设备回读到的
// appVersion / 矩阵 / 档案会被贴到新设备的快照上（观察到「device 是 AE61 Pro、profile 却是 nexus61x」）。
//
// ① 纯函数部分直接 import readOnlyGuard.mjs（Node 可解析）。
// ② 端到端部分用 Vite ssrLoadModule 加载真正的 keyboardService.js，用虚拟 stub 顶替 HID SDK：
//    既不依赖真实构建产物，也保证测试进程绝不触碰 HID 设备（假设备只在内存里 open）。
//    注意 Vite 8 会把裸包名先外部化再交给插件，stub 必须配合 resolve.noExternal 才生效（见 BARE_STUBS）。
// ③ CalibrationModal.jsx 的坐标回落：同样经 Vite SSR 加载（stub 掉 React / 图标 / i18n），
//    验证 NEXUS61X 跳过 64 键硬编码表、直接用配列自带 row/col，其它配列行为不变。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  DIAGNOSTICS_LINE_MAX_LENGTH,
  DIAGNOSTICS_LOG_PREFIX,
  buildDiagnostics,
  cloneDiagnostics,
  createConnectionToken,
  deviceIdentity,
  enrichDiagnostics,
  formatDiagnosticsLine,
  isCurrentConnectionToken,
  maskDeviceInfo,
  maskSerial,
} from '../src/services/readOnlyGuard.mjs';
import { LAYOUT_NEXUS61X } from '../src/constants/nexus61xLayout.mjs';

const SOURCE_ROOT = fileURLToPath(new URL('..', import.meta.url));

// ─────────────────────────────────────────────────────────────────────────────
// ① 纯函数
// ─────────────────────────────────────────────────────────────────────────────

test('deviceIdentity / createConnectionToken carry the decimal VID:PID, the handle id and the connection seq', () => {
  assert.equal(deviceIdentity({ vendorId: 0x1ca6, productId: 0x6a07 }), '7334:27143');
  assert.equal(deviceIdentity({ vendorId: 0x1ca6 }), null);
  assert.equal(deviceIdentity({ productId: 0x6a07 }), null);
  assert.equal(deviceIdentity(null), null);

  const token = createConnectionToken(3, { vendorId: 0x1ca6, productId: 0x6a07, id: 'dev-61x' });
  assert.deepEqual(token, { seq: 3, identity: '7334:27143', deviceId: 'dev-61x' });
  assert.ok(Object.isFrozen(token), '令牌应不可变，避免被回读闭包意外改写');
  assert.deepEqual(createConnectionToken('x', {}), { seq: null, identity: null, deviceId: null });
  // 每次都是新对象：引用相等即「同一次连接」
  assert.notEqual(createConnectionToken(1, {}), createConnectionToken(1, {}));
});

test('isCurrentConnectionToken: only the same token on a still-connected service with the same handle counts', () => {
  const deviceA = { vendorId: 0x1ca6, productId: 0x6a07, id: 'dev-A' };
  const deviceB = { vendorId: 0x1ca6, productId: 0x300b, id: 'dev-B' };
  const tokenA = createConnectionToken(1, deviceA);
  const tokenB = createConnectionToken(2, deviceB);

  assert.equal(isCurrentConnectionToken(tokenA, tokenA, { connected: true, device: deviceA }), true);
  // 切换到另一台设备（新令牌）→ 旧令牌失效
  assert.equal(isCurrentConnectionToken(tokenA, tokenB, { connected: true, device: deviceB }), false);
  // 拔出 / 断开：令牌引用可能还没换，但已不处于连接状态
  assert.equal(isCurrentConnectionToken(tokenA, tokenA, { connected: false, device: null }), false);
  assert.equal(isCurrentConnectionToken(tokenA, tokenA, { connected: false, device: deviceA }), false);
  // 保险：引用相同但句柄已换成别的身份 / 别的 id（不应发生，发生了也不能写入）
  assert.equal(isCurrentConnectionToken(tokenA, tokenA, { connected: true, device: deviceB }), false, 'VID:PID 不一致');
  assert.equal(isCurrentConnectionToken(tokenA, tokenA, { connected: true, device: { ...deviceA, id: 'dev-other' } }), false, '句柄 id 不一致');
  // 身份 / id 缺失（无法判定）时只看引用与连接状态
  const tokenAnon = createConnectionToken(1, {});
  assert.equal(isCurrentConnectionToken(tokenAnon, tokenAnon, { connected: true, device: {} }), true);
  assert.equal(isCurrentConnectionToken(tokenAnon, tokenAnon, { connected: true }), true);
  // 空 / 不一致
  assert.equal(isCurrentConnectionToken(null, null, { connected: true }), false);
  assert.equal(isCurrentConnectionToken(tokenA, null, { connected: true }), false);
  assert.equal(isCurrentConnectionToken(tokenA, tokenA), false, '默认未连接');
});

test('maskDeviceInfo masks sn / serialNumber on a copy and keeps every other field', () => {
  const info = {
    type: 1, subType: 2, boardId: 0x1234,
    appVersion: '0.0.6.0', pcbVersion: '1-0-0-0', runModeVersion: 3,
    sn: 'SN-00001234', timestamp: '2026-12-09 00:00:00',
    name: 'Nexus 61X', model: 'Nexus 61X', productName: 'Nexus 61X',
  };
  const masked = maskDeviceInfo(info);
  assert.notEqual(masked, info, '必须是副本');
  assert.equal(masked.sn, '****1234');
  assert.equal(masked.serialNumber, undefined);
  assert.equal(info.sn, 'SN-00001234', '原对象不得被改动');
  for (const key of ['type', 'subType', 'boardId', 'appVersion', 'pcbVersion', 'runModeVersion', 'timestamp', 'name', 'model', 'productName']) {
    assert.equal(masked[key], info[key], key);
  }
  assert.equal(JSON.stringify(masked).includes('SN-00001234'), false);

  const both = maskDeviceInfo({ sn: 'ABCDEFGH', serialNumber: 'IJ KL-9999' });
  assert.deepEqual(both, { sn: '****EFGH', serialNumber: '****9999' });
  assert.deepEqual(maskDeviceInfo({ sn: '', serialNumber: null, appVersion: '1.0.0.0' }), { sn: '', serialNumber: null, appVersion: '1.0.0.0' }, '空 SN 本就不含信息，保持原样');
  assert.equal(maskDeviceInfo(null), null);
  assert.equal(maskDeviceInfo('x'), 'x');
  assert.equal(maskSerial('SN-00001234'), '****1234');
});

test('buildDiagnostics records connectionSeq so the snapshot can be matched against readback logs', () => {
  const snapshot = buildDiagnostics({
    device: { vendorId: 0x1ca6, productId: 0x6a07, productName: 'Nexus 61X' },
    profile: { id: 'nexus61x', name: 'Nexus 61X 磁轴键盘' },
    serialNumber: 'SN-00001234',
    connectionSeq: 7,
    capturedAt: '2026-12-09T00:00:00.000Z',
  });
  assert.equal(snapshot.connectionSeq, 7);
  assert.equal(snapshot.readback, 'pending');
  assert.equal(snapshot.appVersion, null);
  assert.equal(JSON.stringify(snapshot).includes('SN-00001234'), false);
  assert.equal(buildDiagnostics({}).connectionSeq, null);

  // 补全只应作用于本次连接的那份快照对象；副本不受影响
  enrichDiagnostics(snapshot, { appVersion: '0.0.6.0', readback: 'done' });
  assert.equal(snapshot.appVersion, '0.0.6.0');
  const copy = cloneDiagnostics(snapshot);
  assert.equal(copy.connectionSeq, 7);
  assert.equal(copy.appVersion, '0.0.6.0');
});

test('formatDiagnosticsLine: one line, JSON.parse round-trips the snapshot, no raw SN, oversized collections are folded', () => {
  const collections = [
    { usagePage: 0xffb0, usage: 1 }, { usagePage: 1, usage: 6 }, { usagePage: 0xff00 },
  ];
  const snapshot = enrichDiagnostics(buildDiagnostics({
    device: { vendorId: 0x1ca6, productId: 0x6a07, productName: 'Nexus 61X\0', serialNumber: 'SN-00001234', collections },
    profile: { id: 'nexus61x', name: 'Nexus 61X 磁轴键盘' },
    readOnly: true,
    connectionSeq: 3,
    capturedAt: '2026-12-09T00:00:00.000Z',
  }), { appVersion: '0.0.6.0', matrixKeyCount: 61, readback: 'done' });

  const line = formatDiagnosticsLine(snapshot);
  assert.equal(typeof line, 'string');
  assert.equal(/\r|\n/.test(line), false, '必须是单行');
  assert.deepEqual(JSON.parse(line), JSON.parse(JSON.stringify(snapshot)), 'JSON.parse 可完整还原快照');
  assert.equal(line.includes('SN-00001234'), false, '不含 SN 原文');
  assert.equal(JSON.parse(line).snMasked, '****1234');
  assert.equal(JSON.parse(line).connectionSeq, 3);
  assert.equal(JSON.parse(line).readback, 'done');
  assert.equal(formatDiagnosticsLine(null), 'null');
  assert.equal(formatDiagnosticsLine(undefined), 'null');
  assert.equal(formatDiagnosticsLine('x'), '"x"');

  // 体积控制：collections 过大时折叠成数量，其余字段（含打码 SN）原样保留
  const huge = buildDiagnostics({
    device: { vendorId: 1, productId: 2, serialNumber: 'ABCDEFGH', collections: Array.from({ length: 2000 }, () => ({ usagePage: 0xffb0, usage: 1 })) },
    connectionSeq: 9,
  });
  assert.ok(JSON.stringify(huge).length > DIAGNOSTICS_LINE_MAX_LENGTH, 'precondition: exceeds the limit');
  const foldedLine = formatDiagnosticsLine(huge);
  assert.ok(foldedLine.length <= DIAGNOSTICS_LINE_MAX_LENGTH, `folded line should stay within the limit (${foldedLine.length})`);
  const folded = JSON.parse(foldedLine);
  assert.equal(folded.collectionsOmitted, true);
  assert.equal(folded.collectionsCount, 2000);
  assert.equal('collections' in folded, false);
  assert.equal(folded.connectionSeq, 9);
  assert.equal(folded.snMasked, '****EFGH');
  assert.equal(foldedLine.includes('ABCDEFGH'), false);
});

// ─────────────────────────────────────────────────────────────────────────────
// ② 端到端：真正的 keyboardService.js + 假 SDK + 假 HID 设备
// ─────────────────────────────────────────────────────────────────────────────

// 假 SDK 通过 globalThis 与测试共享状态（ssrLoadModule 与测试在同一 Node realm 里执行）
const SDK_STUB_SOURCE = `
export default class KeyboardSDK {
  constructor(config) { this.config = config; this.deviceBase = null; this.currentId = null; }
  on() {}
  async closeDevice() {}
  async getDevices() { return globalThis.__diagTest.devices; }
  async init(id) { this.currentId = id; globalThis.__diagTest.log.push(['init', id]); }
  async getDevicesInfo() { return globalThis.__diagTest.sdk.getDevicesInfo(this.currentId); }
  async getDeviceFeature() { return globalThis.__diagTest.sdk.getDeviceFeature(this.currentId); }
  async getDeviceProtocol() { return globalThis.__diagTest.sdk.getDeviceProtocol(this.currentId); }
  async getRateOfReturnList() { return null; }
  async getUSBModeStatus() { return null; }
  async getAxisList() { return null; }
  async getKeyLayoutStyle({ row }) { return globalThis.__diagTest.sdk.getKeyLayoutStyle(this.currentId, row); }
}
`;

const ICONS = ['RotateCcw', 'X', 'CheckCircle2', 'AlertCircle', 'Sparkles', 'Activity', 'Check', 'Zap', 'Cpu', 'Layers', 'ArrowRight', 'Info', 'ChevronDown', 'ChevronUp'];
const STUB_MODULES = {
  '@sparklinkplayjoy/sdk-keyboard-v2': SDK_STUB_SOURCE,
  // CalibrationModal.jsx 的依赖：只为让模块能被 SSR 加载并取出纯函数，不渲染
  react: `
    const noop = () => {};
    export default { createElement: () => null, Fragment: Symbol('Fragment') };
    export const useState = (init) => [typeof init === 'function' ? init() : init, noop];
    export const useMemo = (fn) => fn();
    export const useRef = (value) => ({ current: value });
    export const useCallback = (fn) => fn;
    export const useEffect = noop;
  `,
  'react/jsx-runtime': `export const jsx = () => null; export const jsxs = () => null; export const Fragment = Symbol('Fragment');`,
  // Vite 开发态 SSR 下 esbuild 的 automatic runtime 指向 jsx-dev-runtime
  'react/jsx-dev-runtime': `export const jsxDEV = () => null; export const Fragment = Symbol('Fragment');`,
  'lucide-react': ICONS.map((name) => `export const ${name} = () => null;`).join('\n'),
  '../i18n/LanguageContext': `export function useI18n() { return { t: (s) => s }; }`,
  './KeyTravelIndicator': `export default function KeyTravelIndicator() { return null; }`,
  '../services/keyboardService': `export const keyboardService = { connected: false, getDiagnostics: () => null };`,
};
const stubPlugin = {
  name: 'diagnostics-snapshot-test-stubs',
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

// Vite 8 的 SSR import analysis 会先把能 node-resolve 到 node_modules 的裸包名直接外部化（原生 import 真包），
// 根本不会经过插件的 resolveId；必须用 noExternal 把这些裸包名拉回插件解析链，stub 才真正生效
const BARE_STUBS = ['@sparklinkplayjoy/sdk-keyboard-v2', 'react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'lucide-react'];
assert.ok(
  Object.keys(STUB_MODULES).filter((name) => !name.startsWith('.')).every((name) => BARE_STUBS.includes(name)),
  '每个裸包名 stub 都必须在 noExternal 里，否则会被外部化成真包',
);

let viteServerPromise = null;

async function getViteServer(t) {
  if (!viteServerPromise) {
    viteServerPromise = (async () => {
      const vite = await import('vite');
      return vite.createServer({
        root: SOURCE_ROOT,
        configFile: false,
        logLevel: 'error',
        // 不监听端口、不开 HMR / 文件监听、不做依赖预构建：纯内存转换
        server: { middlewareMode: true, hmr: false, watch: null },
        appType: 'custom',
        optimizeDeps: { noDiscovery: true },
        css: { postcss: { plugins: [] } },
        esbuild: { jsx: 'automatic' },
        resolve: { noExternal: BARE_STUBS },
        plugins: [stubPlugin],
      });
    })().catch((err) => {
      viteServerPromise = null;
      throw err;
    });
  }
  return viteServerPromise.catch((err) => {
    t.skip(`Vite SSR unavailable in this environment: ${err?.message ?? err}`);
    return null;
  });
}

after(async () => {
  const server = await viteServerPromise?.catch(() => null);
  viteServerPromise = null;
  await server?.close();
});

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

const fakeHidDevice = (id, vendorId, productId, productName, serialNumber) => ({
  id,
  vendorId,
  productId,
  productName,
  serialNumber,
  collections: [{ usagePage: 0xffb0, usage: 0x01 }],
  opened: false,
  async open() { this.opened = true; },
  async close() { this.opened = false; },
});

const DEVICE_A = fakeHidDevice('dev-A', 0x1ca6, 0x6a07, 'Nexus 61X', 'SN-AAAA-0001');
const DEVICE_B = fakeHidDevice('dev-B', 0x1ca6, 0x300b, 'AE61 Pro', 'SN-BBBB-0002');
const INFO_A = { type: 1, subType: 2, boardId: 0x61, appVersion: '0.0.6.0', pcbVersion: '1-0-0-0', runModeVersion: 3, sn: 'SN-AAAA-0001', timestamp: '2026-12-09 00:00:00' };
const INFO_B = { type: 1, subType: 9, boardId: 0x61, appVersion: '0.1.2.3', pcbVersion: '2-0-0-0', runModeVersion: 4, sn: 'SN-BBBB-0002', timestamp: '2026-12-09 00:00:00' };
// 每台设备一个矩阵（getKeyLayoutStyle 按行返回；行号从 1 起，row 0 为空行，与 AE64 实测一致）：
// A 有 61 键（14/14/13/12/8），B 有 64 键（14/14/14/14/8）
const MATRIX_ROW_COUNTS = { 'dev-A': [14, 14, 13, 12, 8], 'dev-B': [14, 14, 14, 14, 8] };
const MATRIX_KEY_COUNT = Object.fromEntries(Object.entries(MATRIX_ROW_COUNTS).map(([id, rows]) => [id, rows.reduce((a, b) => a + b, 0)]));
const keyLayoutStyleFor = (id, row) => {
  const count = MATRIX_ROW_COUNTS[id]?.[row - 1] || 0;
  return { keyLayoutStyle: Array.from({ length: count }, (_, col) => ({ row: 1, col, ratio: 1 })) };
};

// 测试期间接管 console（服务会打很多日志），并收集 debug / log 调用供断言
const consoleCapture = { debug: [], log: [], warn: [], originals: null };
const installConsoleCapture = () => {
  consoleCapture.originals = { debug: console.debug, log: console.log, warn: console.warn };
  console.debug = (...args) => consoleCapture.debug.push(args);
  console.log = (...args) => consoleCapture.log.push(args);
  console.warn = (...args) => consoleCapture.warn.push(args);
};
const restoreConsole = () => {
  Object.assign(console, consoleCapture.originals);
  consoleCapture.originals = null;
};
const resetCapture = () => { consoleCapture.debug = []; consoleCapture.log = []; consoleCapture.warn = []; };

const waitFor = async (predicate, { timeoutMs = 3000, intervalMs = 10, label = 'condition' } = {}) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error(`waitFor timed out: ${label}`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const summary = (args) => args.map((a) => (typeof a === 'string' ? a : (() => { try { return JSON.stringify(a); } catch { return String(a); } })())).join(' ');
const abandonCalls = () => consoleCapture.debug.filter((args) => summary(args).includes('后台回读放弃'));
// 诊断日志：对象行 `[PREFIX, label, 对象]`（浏览器控制台）与 JSON 行 `[PREFIX, label, 单行字符串]`（Electron 日志文件）
const diagLines = (label) => consoleCapture.log.filter((args) => args[0] === DIAGNOSTICS_LOG_PREFIX && args[1] === label);
const diagJson = (label) => diagLines(label).filter((args) => typeof args[2] === 'string').map((args) => JSON.parse(args[2]));
const diagObjects = (label) => diagLines(label).filter((args) => args[2] && typeof args[2] === 'object').map((args) => args[2]);

async function loadKeyboardService(t) {
  const server = await getViteServer(t);
  if (!server) return null;
  return server.ssrLoadModule('/src/services/keyboardService.js');
}

// 每个场景开始前把假 SDK 的应答重置为「立即返回本设备的真实信息」
const resetSdkHooks = () => {
  globalThis.__diagTest = {
    devices: [DEVICE_A, DEVICE_B],
    log: [],
    sdk: {
      getDevicesInfo: (id) => (id === 'dev-A' ? INFO_A : INFO_B),
      getDeviceFeature: () => null,
      getDeviceProtocol: () => null,
      getKeyLayoutStyle: (id, row) => keyLayoutStyleFor(id, row),
    },
  };
};

test('switching devices while the first readback is still pending never contaminates the new snapshot', async (t) => {
  const mod = await loadKeyboardService(t);
  if (!mod) return;
  const { keyboardService } = mod;
  resetSdkHooks();
  resetCapture();
  installConsoleCapture();
  try {
    // A 的 getDevicesInfo 挂起，模拟「后台回读尚未完成」
    const pendingA = deferred();
    globalThis.__diagTest.sdk.getDevicesInfo = (id) => (id === 'dev-A' ? pendingA.promise : Promise.resolve(INFO_B));

    assert.equal(await keyboardService.autoConnect(DEVICE_A), true);
    const snapshotA = keyboardService.getDiagnostics();
    const seqA = snapshotA.connectionSeq;
    assert.equal(typeof seqA, 'number');
    assert.equal(snapshotA.productIdHex, '0x6A07');
    assert.equal(snapshotA.readback, 'pending');

    // 切到 B：新快照、新令牌（connectionSeq +1）
    assert.equal(await keyboardService.switchDevice(DEVICE_B), true);
    const snapshotB = keyboardService.getDiagnostics();
    assert.equal(snapshotB.connectionSeq, seqA + 1);
    assert.equal(snapshotB.vendorIdHex, '0x1CA6');
    assert.equal(snapshotB.productIdHex, '0x300B');
    assert.equal(snapshotB.productName, 'AE61 Pro');
    assert.equal(snapshotB.readback, 'pending');

    // A 的回读此时才完成
    pendingA.resolve(INFO_A);

    // A 的闭包：放弃并 console.debug
    await waitFor(() => abandonCalls().length >= 1, { label: 'A 的后台回读应放弃并输出 console.debug' });
    const abandoned = summary(abandonCalls()[0]);
    assert.match(abandoned, /getDevicesInfo/);
    assert.match(abandoned, new RegExp(`"connectionSeq":${seqA}`));
    assert.match(abandoned, /"device":"7334:27143"/);

    // B 的回读正常完成
    await waitFor(() => keyboardService.getDiagnostics()?.readback === 'done', { label: 'B 的后台回读完成' });
    // 给 A 的闭包充分时间跑完（若它没有放弃，会继续发查询并写状态）
    await sleep(50);

    const finalDiagnostics = keyboardService.getDiagnostics();
    assert.equal(finalDiagnostics.connectionSeq, seqA + 1, '仍是 B 的快照');
    assert.equal(finalDiagnostics.vendorIdHex, '0x1CA6');
    assert.equal(finalDiagnostics.productIdHex, '0x300B');
    assert.equal(finalDiagnostics.productName, 'AE61 Pro');
    assert.equal(finalDiagnostics.snMasked, '****0002');
    assert.equal(finalDiagnostics.appVersion, INFO_B.appVersion, 'appVersion 必须是 B 的');
    assert.equal(finalDiagnostics.appVersion === INFO_A.appVersion, false, '不得混入 A 的 appVersion');
    assert.equal(finalDiagnostics.matrixKeyCount, MATRIX_KEY_COUNT['dev-B'], '矩阵键数必须是 B 的');
    assert.notEqual(finalDiagnostics.matrixKeyCount, MATRIX_KEY_COUNT['dev-A'], '不得混入 A 的矩阵键数');
    assert.notEqual(finalDiagnostics.profile.id, 'nexus61x', '档案不得被 A（61X）污染');
    const { analyzeDeviceCapabilities } = await (await getViteServer(t)).ssrLoadModule('/src/constants/deviceProfiles.js');
    // 与 service 内档案重算使用同一组输入（握手名 + 回读到的矩阵键数）
    const expectedB = analyzeDeviceCapabilities({
      vendorId: DEVICE_B.vendorId, productId: DEVICE_B.productId, productName: 'AE61 Pro', sdkRates: null, keyCount: MATRIX_KEY_COUNT['dev-B'],
    });
    assert.equal(expectedB.id === 'nexus61x', false, 'precondition: B 的档案不是 61X');
    assert.equal(finalDiagnostics.profile.id, expectedB.id);
    assert.equal(finalDiagnostics.profile.name, expectedB.name);
    assert.equal(finalDiagnostics.readback, 'done');
    assert.equal(JSON.stringify(finalDiagnostics).includes(DEVICE_A.serialNumber), false, '快照不含 SN 原文');
    assert.equal(JSON.stringify(finalDiagnostics).includes(DEVICE_B.serialNumber), false, '快照不含 SN 原文');

    // service 自身状态同样是 B 的：没有被 A 的回读覆盖
    assert.equal(keyboardService.connected, true);
    assert.equal(keyboardService.device, DEVICE_B);
    assert.equal(keyboardService.deviceInfo.appVersion, INFO_B.appVersion);
    assert.equal(keyboardService.deviceInfo.sn, INFO_B.sn, 'deviceInfo 保留原值供既有逻辑使用');
    assert.equal(keyboardService.deviceProfile.id, expectedB.id);
    assert.equal(abandonCalls().length, 1, 'A 的闭包在第一个 await 后就放弃，不再有后续阶段');

    // 控制台：读取芯片参数那条日志只输出脱敏副本；其余日志（含扫描到的设备列表）不含 SN 原文
    const infoLogs = consoleCapture.log.filter((args) => summary(args).includes('成功读取键盘硬件芯片参数与出厂 SN 码'));
    assert.equal(infoLogs.length, 1, '只有 B 的回读打印了芯片参数');
    assert.match(summary(infoLogs[0]), /SN 已打码/);
    const loggedInfo = infoLogs[0][1];
    assert.equal(loggedInfo.sn, '****0002');
    assert.equal(loggedInfo.appVersion, INFO_B.appVersion);
    assert.equal(loggedInfo.pcbVersion, INFO_B.pcbVersion);
    assert.equal(loggedInfo.type, INFO_B.type);
    const allLogs = [...consoleCapture.log, ...consoleCapture.debug, ...consoleCapture.warn].map(summary).join('\n');
    assert.equal(allLogs.includes(DEVICE_A.serialNumber), false, '日志不得出现 A 的 SN 原文');
    assert.equal(allLogs.includes(INFO_A.sn), false);
    const infoOnly = consoleCapture.log.filter((args) => summary(args).includes('芯片参数')).map(summary).join('\n');
    assert.equal(infoOnly.includes(DEVICE_B.serialNumber), false, '芯片参数日志不得出现 B 的 SN 原文');

    // 每条诊断日志除对象形式外都附带一行可 JSON.parse 的单行字符串（Electron console-message 只给文本），
    // JSON 行与对象行内容一致、不含 SN 原文；回读中断在本场景未发生
    assert.equal(diagJson('连接').length, 2, 'A、B 各一条「连接」JSON 行');
    assert.equal(diagObjects('连接').length, 2, '对象形式保留给浏览器控制台');
    const [connectJsonA, connectJsonB] = diagJson('连接');
    assert.equal(connectJsonA.connectionSeq, seqA);
    assert.equal(connectJsonA.productIdHex, '0x6A07');
    assert.equal(connectJsonB.connectionSeq, seqA + 1);
    assert.equal(connectJsonB.productIdHex, '0x300B');
    assert.equal(connectJsonB.productName, 'AE61 Pro');
    assert.equal(connectJsonB.readback, 'pending');
    assert.equal(connectJsonB.appVersion, null);
    // 对象行打印的是活引用（浏览器控制台里会随后续补全原地更新），JSON 行则是打印那一刻的冻结快照（连接时 = pending）；
    // 身份字段两者一致（profile / appVersion / readback 会被回读补全，不在此比较）
    const connectObjectB = diagObjects('连接').at(-1);
    for (const field of ['capturedAt', 'connectionSeq', 'readOnly', 'vendorIdHex', 'productIdHex', 'productName', 'snMasked', 'collections']) {
      assert.deepEqual(connectJsonB[field], JSON.parse(JSON.stringify(connectObjectB))[field], `连接 JSON 行的 ${field} 应与对象行一致`);
    }
    assert.equal(connectJsonB.readback, 'pending');
    assert.equal(connectObjectB.readback, 'done', '对象行是活引用，回读后已原地更新');
    assert.equal(diagJson('回读完成').length, 1);
    const [doneJson] = diagJson('回读完成');
    assert.equal(doneJson.connectionSeq, seqA + 1);
    assert.equal(doneJson.productIdHex, '0x300B');
    assert.equal(doneJson.appVersion, INFO_B.appVersion);
    assert.equal(doneJson.matrixKeyCount, MATRIX_KEY_COUNT['dev-B']);
    assert.equal(doneJson.profile.id, expectedB.id);
    assert.equal(doneJson.readback, 'done');
    const { blockedWrites, ...snapshotOnly } = finalDiagnostics;
    assert.deepEqual(blockedWrites, { total: 0, byMethod: {} }, 'getDiagnostics() 额外附带拦截统计');
    assert.deepEqual(doneJson, snapshotOnly, 'JSON 行与 getDiagnostics() 的快照内容一致');
    assert.equal(diagJson('回读中断').length, 0, '本场景没有回读中断');
    for (const args of [...diagLines('连接'), ...diagLines('回读完成')]) {
      assert.equal(args.some((a) => typeof a === 'string' && a.includes(DEVICE_A.serialNumber)), false);
      assert.equal(args.some((a) => typeof a === 'string' && a.includes(DEVICE_B.serialNumber)), false);
    }
    // 放弃 debug 的载荷同样是单行 JSON 字符串，可解析
    assert.equal(typeof abandonCalls()[0][2], 'string');
    assert.deepEqual(JSON.parse(abandonCalls()[0][2]), {
      stage: 'getDevicesInfo',
      snapshot: { connectionSeq: seqA, device: '7334:27143' },
      current: { connected: true, device: `7334:${DEVICE_B.productId}` },
    });
  } finally {
    restoreConsole();
    await keyboardService.closeDevice();
  }
});

test('a readback that resumes after the device was switched mid-way cannot overwrite the new device state or profile', async (t) => {
  const mod = await loadKeyboardService(t);
  if (!mod) return;
  const { keyboardService } = mod;
  resetSdkHooks();
  resetCapture();
  installConsoleCapture();
  try {
    // A 的第 1 步立即完成（deviceInfo 已写入 A 的 appVersion），第 2 步 getDeviceFeature 挂起
    const pendingFeatureA = deferred();
    globalThis.__diagTest.sdk.getDeviceFeature = (id) => (id === 'dev-A' ? pendingFeatureA.promise : Promise.resolve({ mechanical: false, magnetic: true }));

    assert.equal(await keyboardService.autoConnect(DEVICE_A), true);
    await waitFor(() => keyboardService.deviceInfo?.appVersion === INFO_A.appVersion, { label: 'A 的第 1 步回读完成' });
    const seqA = keyboardService.getDiagnostics().connectionSeq;

    assert.equal(await keyboardService.switchDevice(DEVICE_B), true);
    assert.equal(keyboardService.getDiagnostics().connectionSeq, seqA + 1, '切换后快照已是 B 的（新令牌 / 新序号）');

    pendingFeatureA.resolve({ mechanical: true, magnetic: false, usb: true });
    await waitFor(() => abandonCalls().length >= 1, { label: 'A 的闭包应放弃' });
    assert.match(summary(abandonCalls()[0]), /getDeviceFeature/);
    assert.match(summary(abandonCalls()[0]), new RegExp(`"connectionSeq":${seqA}`));
    await waitFor(() => keyboardService.getDiagnostics()?.readback === 'done', { label: 'B 的后台回读完成' });
    await sleep(50);

    const finalDiagnostics = keyboardService.getDiagnostics();
    assert.equal(finalDiagnostics.connectionSeq, seqA + 1);
    assert.equal(finalDiagnostics.productIdHex, '0x300B');
    assert.equal(finalDiagnostics.appVersion, INFO_B.appVersion);
    assert.equal(finalDiagnostics.readback, 'done');
    assert.equal(keyboardService.deviceInfo.appVersion, INFO_B.appVersion);
    assert.deepEqual(keyboardService.deviceFeatures, { mechanical: false, magnetic: true }, '特性是 B 的，不是 A 挂起后才返回的那份');
    assert.notEqual(keyboardService.deviceProfile.id, 'nexus61x', 'A 闭包末尾的档案重算不得执行');
    assert.equal(keyboardService.deviceProfile.productId, DEVICE_B.productId);
  } finally {
    restoreConsole();
    await keyboardService.closeDevice();
  }
});

test('unplugging during readback abandons it: the snapshot keeps the device identity, is marked abandoned and gets no firmware data', async (t) => {
  const mod = await loadKeyboardService(t);
  if (!mod) return;
  const { keyboardService } = mod;
  resetSdkHooks();
  resetCapture();
  installConsoleCapture();
  try {
    const pendingA = deferred();
    globalThis.__diagTest.sdk.getDevicesInfo = (id) => (id === 'dev-A' ? pendingA.promise : Promise.resolve(INFO_B));

    assert.equal(await keyboardService.autoConnect(DEVICE_A), true);
    const seqA = keyboardService.getDiagnostics().connectionSeq;

    // 物理拔出：服务走 _resetDeviceHandle（connected=false，device/deviceInfo 清空）
    keyboardService._resetDeviceHandle();
    assert.equal(keyboardService.connected, false);

    pendingA.resolve(INFO_A);
    await waitFor(() => keyboardService.getDiagnostics()?.readback === 'abandoned', { label: '快照应标记为 abandoned' });
    await sleep(50);

    const finalDiagnostics = keyboardService.getDiagnostics();
    assert.equal(finalDiagnostics.connectionSeq, seqA, '没有新设备，仍是 A 的快照');
    assert.equal(finalDiagnostics.productIdHex, '0x6A07');
    assert.equal(finalDiagnostics.productName, 'Nexus 61X');
    assert.equal(finalDiagnostics.readback, 'abandoned');
    assert.equal(finalDiagnostics.appVersion, null, '断开后回读到的固件版本不得写入快照');
    assert.equal(finalDiagnostics.matrixKeyCount, null);
    assert.equal(finalDiagnostics.profile.id, 'nexus61x', '档案仍是连接时识别的结果');
    assert.equal(keyboardService.deviceInfo, null, '断开后 deviceInfo 保持为空，未被 A 的回读回填');
    assert.equal(keyboardService.device, null);
    assert.equal(abandonCalls().length, 1);
  } finally {
    restoreConsole();
    await keyboardService.closeDevice();
  }
});

test('readback without any switch still enriches the snapshot in place (no regression)', async (t) => {
  const mod = await loadKeyboardService(t);
  if (!mod) return;
  const { keyboardService } = mod;
  resetSdkHooks();
  resetCapture();
  installConsoleCapture();
  try {
    assert.equal(await keyboardService.autoConnect(DEVICE_A), true);
    const seqA = keyboardService.getDiagnostics().connectionSeq;
    await waitFor(() => keyboardService.getDiagnostics()?.readback === 'done', { label: 'A 的后台回读完成' });

    const diagnostics = keyboardService.getDiagnostics();
    assert.equal(diagnostics.connectionSeq, seqA, '没有新的握手，序号不变');
    assert.equal(diagnostics.productIdHex, '0x6A07');
    assert.equal(diagnostics.appVersion, INFO_A.appVersion);
    assert.equal(diagnostics.matrixKeyCount, MATRIX_KEY_COUNT['dev-A']);
    assert.equal(diagnostics.profile.id, 'nexus61x');
    assert.equal(diagnostics.readback, 'done');
    assert.equal(abandonCalls().length, 0, '没有切换，不应有任何放弃');
    assert.equal(keyboardService.deviceProfile.id, 'nexus61x');
    assert.equal(keyboardService.deviceInfo.appVersion, INFO_A.appVersion);
  } finally {
    restoreConsole();
    await keyboardService.closeDevice();
  }
});

test('a readback that ends in an error logs a 回读中断 JSON line carrying readback:error (and still no raw SN)', async (t) => {
  const mod = await loadKeyboardService(t);
  if (!mod) return;
  const { keyboardService } = mod;
  resetSdkHooks();
  resetCapture();
  installConsoleCapture();
  // 回读完成时的 emitChange 若有订阅者抛错，会进入闭包的 catch 分支（回读中断）；连接时的广播 info 还没有 appVersion，不抛
  const unsubscribe = keyboardService.subscribe((state) => {
    if (state.info?.appVersion) throw new Error('listener exploded');
  });
  try {
    assert.equal(await keyboardService.autoConnect(DEVICE_A), true);
    await waitFor(() => keyboardService.getDiagnostics()?.readback === 'error', { label: '快照应标记为 error' });
    await sleep(30);

    const finalDiagnostics = keyboardService.getDiagnostics();
    assert.equal(finalDiagnostics.readback, 'error');
    assert.match(finalDiagnostics.readbackError, /listener exploded/);
    assert.equal(finalDiagnostics.appVersion, INFO_A.appVersion, '出错前已回读到的字段保留');
    const [errorJson] = diagJson('回读中断');
    assert.equal(diagJson('回读中断').length, 1);
    assert.equal(errorJson.readback, 'error');
    assert.match(errorJson.readbackError, /listener exploded/);
    assert.deepEqual(errorJson, Object.fromEntries(Object.entries(finalDiagnostics).filter(([key]) => key !== 'blockedWrites')));
    // 「回读完成」那两行在广播之前就已输出（广播抛错才进入中断分支），同样可解析且不含 SN 原文
    assert.equal(diagJson('回读完成').length, 1);
    assert.equal(diagJson('回读完成')[0].readback, 'done');
    assert.equal(diagObjects('回读中断').length, 1);
    assert.equal(summary(diagLines('回读中断')[0]).includes(DEVICE_A.serialNumber), false);
    // 回读中断不改变已连接状态，档案仍是连接时识别的结果
    assert.equal(keyboardService.connected, true);
    assert.equal(keyboardService.deviceProfile.id, 'nexus61x');
  } finally {
    unsubscribe();
    restoreConsole();
    await keyboardService.closeDevice();
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// ③ CalibrationModal.jsx：NEXUS61X 跳过 64 键硬编码坐标表
// ─────────────────────────────────────────────────────────────────────────────

const modalSource = readFileSync(new URL('../src/components/CalibrationModal.jsx', import.meta.url), 'utf8');

test('CalibrationModal resolves hwMatrixMap → hwKeyCoords → the shared fallback with the 61X flag (source wiring)', () => {
  const body = modalSource.slice(modalSource.indexOf('const resolveHwCoord = (k) =>'), modalSource.indexOf('// 1. 进入校准模式'));
  assert.ok(body.length > 0);
  assert.match(body, /if \(hwMatrixMap && hwMatrixMap\[k\.id\]\)/);
  assert.match(body, /if \(hwKeyCoords && hwKeyCoords\[k\.id\]\)/);
  assert.match(body, /return resolveCalibrationHwCoord\(k, \{ findHwCoords, isNexus61x \}\);/);
  // 61X 判定：档案优先，其次按配列结构（Fn 的 label 为 FN1 / Menu 键）
  assert.match(modalSource, /isNexus61XProfile\(deviceProfile\)/);
  assert.match(modalSource, /k\.id === 'Fn' && k\.label === 'FN1'/);
  assert.match(modalSource, /k\.id === 'Menu'/);
  assert.match(modalSource, /import \{ isNexus61XProfile \} from '\.\.\/constants\/nexus61xLayout\.mjs';/);
});

test('the 61X layout markers (Fn labelled FN1, Menu key) are unique among the built-in layouts', async (t) => {
  const server = await getViteServer(t);
  if (!server) return;
  const layouts = await server.ssrLoadModule('/src/constants/keyboardLayouts.js');
  const { DV63_LAYOUT } = await server.ssrLoadModule('/src/constants/dv63Layout.js');
  const flat = (layout) => layout.flat().filter((k) => k && !k.isSpacer && !k.gap && k.id);
  const has61xMarkers = (layout) => {
    const keys = flat(layout);
    return keys.some((k) => k.id === 'Fn' && k.label === 'FN1') || keys.some((k) => k.id === 'Menu');
  };
  assert.equal(has61xMarkers(LAYOUT_NEXUS61X), true);
  assert.equal(has61xMarkers(layouts.LAYOUT_NEXUS61X), true);
  for (const [name, layout] of Object.entries({
    LAYOUT_60: layouts.LAYOUT_60, LAYOUT_64: layouts.LAYOUT_64, LAYOUT_68: layouts.LAYOUT_68,
    LAYOUT_75: layouts.LAYOUT_75, LAYOUT_87: layouts.LAYOUT_87, LAYOUT_98: layouts.LAYOUT_98,
    LAYOUT_104: layouts.LAYOUT_104, DV63_LAYOUT,
  })) {
    assert.equal(has61xMarkers(layout), false, `${name} 不得被误判为 61X`);
  }
});

test('NEXUS61X calibration fallback uses the layout row/col and skips both the 64-key table and the App findHwCoords probe', async (t) => {
  const server = await getViteServer(t);
  if (!server) return;
  const { resolveCalibrationHwCoord } = await server.ssrLoadModule('/src/components/CalibrationModal.jsx');
  assert.equal(typeof resolveCalibrationHwCoord, 'function');

  // 模拟 App.jsx 的 findHwCoords：真机矩阵为空时内含同一张 64 键表（对 61X 是错的）
  const legacyTable = { Space: [5, 6], AltRight: [5, 9], Fn: [5, 10], ShiftRight: [4, 12], Enter: [3, 13], Backslash: [2, 13] };
  const appFindHwCoords = (id) => {
    const hit = legacyTable[id];
    return hit ? { row: hit[0], col: hit[1] } : null;
  };
  const keyById = (id) => {
    const matches = LAYOUT_NEXUS61X.flat().filter((k) => k.id === id);
    assert.equal(matches.length, 1, `expected exactly one ${id}`);
    return matches[0];
  };

  // 61X：每一键都等于配列自带的 row/col（官方回退表），findHwCoords 被完全忽略
  for (const key of LAYOUT_NEXUS61X.flat()) {
    assert.deepEqual(
      resolveCalibrationHwCoord(key, { isNexus61x: true, findHwCoords: appFindHwCoords }),
      { row: key.row, col: key.col },
      `${key.id} (${key.label})`,
    );
    assert.deepEqual(resolveCalibrationHwCoord(key, { isNexus61x: true }), { row: key.row, col: key.col });
  }
  assert.deepEqual(resolveCalibrationHwCoord(keyById('Fn'), { isNexus61x: true, findHwCoords: appFindHwCoords }), { row: 5, col: 13 }, 'FN1 → 5,13');
  assert.deepEqual(resolveCalibrationHwCoord(keyById('AltRight'), { isNexus61x: true, findHwCoords: appFindHwCoords }), { row: 5, col: 10 }, 'AltRight → 5,10');
  assert.deepEqual(resolveCalibrationHwCoord(keyById('Space'), { isNexus61x: true, findHwCoords: appFindHwCoords }), { row: 5, col: 6 });
  assert.deepEqual(resolveCalibrationHwCoord(keyById('ShiftRight'), { isNexus61x: true, findHwCoords: appFindHwCoords }), { row: 4, col: 13 });
  assert.deepEqual(resolveCalibrationHwCoord(keyById('Menu'), { isNexus61x: true, findHwCoords: appFindHwCoords }), { row: 5, col: 11 });

  // 非 61X：行为与改动前完全一致——findHwCoords 优先，其次 64 键表，最后配列 row/col
  assert.deepEqual(resolveCalibrationHwCoord(keyById('Fn'), { findHwCoords: appFindHwCoords }), { row: 5, col: 10 });
  assert.deepEqual(resolveCalibrationHwCoord(keyById('AltRight'), { findHwCoords: appFindHwCoords }), { row: 5, col: 9 });
  assert.deepEqual(resolveCalibrationHwCoord(keyById('Fn')), { row: 5, col: 10 });
  assert.deepEqual(resolveCalibrationHwCoord(keyById('AltRight')), { row: 5, col: 9 });
  assert.deepEqual(resolveCalibrationHwCoord(keyById('ShiftRight')), { row: 4, col: 12 });
  assert.deepEqual(resolveCalibrationHwCoord(keyById('Menu')), { row: 5, col: 11 }, '不在表里的键回落配列 row/col');
  assert.deepEqual(resolveCalibrationHwCoord(keyById('Escape')), { row: 1, col: 0 });
  // 探针返回无效值时继续回落
  assert.deepEqual(resolveCalibrationHwCoord(keyById('Escape'), { findHwCoords: () => ({ row: 'x' }) }), { row: 1, col: 0 });
  // 没有 row/col 的键：视觉行列兜底；无 id：默认 1,0
  assert.deepEqual(resolveCalibrationHwCoord({ id: 'X', rIdx: 2, cIdx: 3, colSeq: 3 }), { row: 3, col: 3 });
  assert.deepEqual(resolveCalibrationHwCoord(null), { row: 1, col: 0 });
  assert.deepEqual(resolveCalibrationHwCoord({ id: 'X' }, { isNexus61x: true }), { row: 1, col: 0 });
});
