// NEXUS61X 官方 61 键配列 + 身份优先级回归测试
//
// 纯数据 / 纯逻辑部分只 import .mjs（Node 可直接解析）。
// 接入层（keyboardLayouts.js / deviceProfiles.js / keyboardService.js / sparklinkEcosystem.js）
// 通过 Vite ssrLoadModule 加载（middlewareMode，不监听端口、不开 HMR/文件监听）；
// jszip 与 HID SDK 用虚拟 stub 顶替：既不依赖缺失的构建依赖，也保证测试进程绝不触碰 HID 设备。
// 注意 Vite 8 会把能 node-resolve 的裸包名先外部化（原生 import 真包）、根本不经过插件，
// stub 必须配合 resolve.noExternal 才真正生效（见下方 BARE_STUBS）。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

import {
  LAYOUT_NEXUS61X,
  NEXUS61X_FALLBACK_COLS,
  NEXUS61X_KEYS,
  NEXUS61X_KEY_COUNT,
  NEXUS61X_ROW_KEY_COUNTS,
  NEXUS61X_WIDTH_UNITS,
  isNexus61XModelAlias,
  isNexus61XProfile,
} from '../src/constants/nexus61xLayout.mjs';
import { NEXUS61X_DEVICE, isNexus61XDevice } from '../src/constants/nexus61x.mjs';

const SOURCE_ROOT = fileURLToPath(new URL('..', import.meta.url));

// 官方前端回退表（不是真机矩阵）：底行视觉行号 4 → row = 4 + 1 = 5；col = fn[4][列下标]
const BOTTOM_ROW_FALLBACK_COORDS = [
  [5, 0], [5, 1], [5, 2], [5, 6], [5, 10], [5, 11], [5, 12], [5, 13],
];

test('NEXUS61X layout has 61 keys in rows of 14/14/13/12/8', () => {
  assert.equal(LAYOUT_NEXUS61X.length, 5);
  assert.deepEqual(LAYOUT_NEXUS61X.map((row) => row.length), [...NEXUS61X_ROW_KEY_COUNTS]);
  assert.equal(NEXUS61X_KEYS.length, NEXUS61X_KEY_COUNT);
  assert.equal(NEXUS61X_KEY_COUNT, 61);
  assert.equal(NEXUS61X_KEYS.length, 14 + 14 + 13 + 12 + 8);
  assert.deepEqual(NEXUS61X_KEYS, LAYOUT_NEXUS61X.flat());
});

test('key ids are unique and keep the official explicit ids (Fn = FN1, Menu)', () => {
  const ids = NEXUS61X_KEYS.map((k) => k.id);
  assert.equal(new Set(ids).size, ids.length, 'key ids must be unique');

  const bottomRow = LAYOUT_NEXUS61X[4];
  assert.deepEqual(
    bottomRow.map((k) => k.id),
    ['ControlLeft', 'MetaLeft', 'AltLeft', 'Space', 'AltRight', 'Menu', 'ControlRight', 'Fn'],
  );
  // 官方底行末项：{ ...yn, label: 'FN1' }，yn = { id: 'Fn', label: 'FN' }
  const fn1 = bottomRow.at(-1);
  assert.equal(fn1.id, 'Fn');
  assert.equal(fn1.label, 'FN1');
  assert.equal(bottomRow.filter((k) => k.id === 'Fn').length, 1);
  assert.ok(ids.includes('Menu'), '61X has a Menu key (official explicit id)');
  // 与通用 60%（LAYOUT_60：Win / Win / App / Ctrl）的底行差异点：没有 MetaRight / ContextMenu
  assert.ok(!ids.includes('MetaRight'));
  assert.ok(!ids.includes('ContextMenu'));

  // 显式 id 原样保留
  for (const explicit of ['ControlLeft', 'AltLeft', 'AltRight', 'ControlRight', 'ShiftLeft', 'ShiftRight']) {
    assert.ok(ids.includes(explicit), `missing official explicit id ${explicit}`);
  }
  // 其余沿用 Hub LAYOUT_60 的命名习惯，便于改键 / 性能 / 灯光复用
  for (const hubId of [
    'Escape', 'Digit1', 'Digit0', 'Minus', 'Equal', 'Backspace',
    'Tab', 'KeyQ', 'KeyP', 'BracketLeft', 'BracketRight', 'Backslash',
    'CapsLock', 'KeyA', 'KeyL', 'Semicolon', 'Quote', 'Enter',
    'KeyZ', 'KeyM', 'Comma', 'Period', 'Slash', 'Space',
  ]) {
    assert.ok(ids.includes(hubId), `missing Hub-style id ${hubId}`);
  }
  assert.equal(LAYOUT_NEXUS61X[0][0].label, 'Esc');
  assert.equal(LAYOUT_NEXUS61X[0].find((k) => k.id === 'Minus').label, '-');
  assert.equal(LAYOUT_NEXUS61X[1].find((k) => k.id === 'MetaLeft' ), undefined, 'Win lives on the bottom row');
  assert.equal(LAYOUT_NEXUS61X[4][1].id, 'MetaLeft');
  assert.equal(LAYOUT_NEXUS61X[4][1].label, 'Win');
});

test('every key carries the same field shape as LAYOUT_60 (id/label/sub?/width/x/y/row/col)', () => {
  for (const key of NEXUS61X_KEYS) {
    assert.deepEqual(Object.keys(key).filter((name) => name !== 'sub').sort(), ['col', 'id', 'label', 'row', 'width', 'x', 'y']);
    assert.equal(typeof key.id, 'string');
    assert.equal(typeof key.label, 'string');
    assert.equal(typeof key.width, 'number');
    assert.equal(typeof key.x, 'number');
    assert.equal(typeof key.y, 'number');
    assert.equal(typeof key.row, 'number');
    assert.equal(typeof key.col, 'number');
    if ('sub' in key) assert.equal(typeof key.sub, 'string');
  }
});

test('x accumulates from unit widths: strictly increasing per row, 15u wide, y = visual row', () => {
  LAYOUT_NEXUS61X.forEach((row, rowIndex) => {
    let cursor = 0;
    row.forEach((key, colIndex) => {
      assert.equal(key.y, rowIndex, `row ${rowIndex} key ${colIndex} y`);
      assert.equal(key.x, cursor, `row ${rowIndex} key ${colIndex} (${key.id}) x should equal sum of previous widths`);
      assert.ok(colIndex === 0 || key.x > row[colIndex - 1].x, `row ${rowIndex} x must strictly increase`);
      cursor += key.width;
    });
    assert.equal(cursor, NEXUS61X_WIDTH_UNITS, `row ${rowIndex} total width`);
    assert.equal(row[0].x, 0);
  });
});

test('key widths follow the official template', () => {
  const widthOf = (id) => {
    const matches = NEXUS61X_KEYS.filter((k) => k.id === id);
    assert.equal(matches.length, 1, `expected exactly one ${id}`);
    return matches[0].width;
  };
  assert.equal(widthOf('Backspace'), 2);
  assert.equal(widthOf('Tab'), 1.5);
  assert.equal(widthOf('Backslash'), 1.5);
  assert.equal(widthOf('CapsLock'), 1.75);
  assert.equal(widthOf('Enter'), 2.25);
  assert.equal(widthOf('ShiftLeft'), 2.25);
  assert.equal(widthOf('ShiftRight'), 2.75);
  assert.equal(widthOf('Space'), 6.25);
  for (const key of LAYOUT_NEXUS61X[4]) {
    if (key.id !== 'Space') assert.equal(key.width, 1.25, `${key.id} width`);
  }
  // 其余全部 1u
  const nonUnit = NEXUS61X_KEYS.filter((k) => k.width !== 1).map((k) => k.id).sort();
  assert.deepEqual(nonUnit, ['Backslash', 'Backspace', 'CapsLock', 'Enter', 'ShiftLeft', 'ShiftRight', 'Space', 'Tab', 'ControlLeft', 'ControlRight', 'Fn', 'Menu', 'MetaLeft', 'AltLeft', 'AltRight'].sort());
});

test('row/col are the official frontend fallback (row = visual row + 1, col = fn table), not a real matrix', () => {
  assert.deepEqual(NEXUS61X_FALLBACK_COLS.map((row) => [...row]), [
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13],
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13],
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 13],
    [0, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 13],
    [0, 1, 2, 6, 10, 11, 12, 13],
  ]);
  LAYOUT_NEXUS61X.forEach((row, rowIndex) => {
    row.forEach((key, colIndex) => {
      assert.equal(key.row, rowIndex + 1, `${key.id} row`);
      assert.equal(key.col, NEXUS61X_FALLBACK_COLS[rowIndex][colIndex] ?? colIndex, `${key.id} col`);
    });
  });
  // 行内与跨行坐标均不重复（每个 (row,col) 只对应一个键）
  const coords = NEXUS61X_KEYS.map((k) => `${k.row}:${k.col}`);
  assert.equal(new Set(coords).size, coords.length);
});

test('bottom-row coordinates equal the official fallback table', () => {
  assert.deepEqual(
    LAYOUT_NEXUS61X[4].map((k) => [k.row, k.col]),
    BOTTOM_ROW_FALLBACK_COORDS,
  );
  const fn1 = LAYOUT_NEXUS61X[4].at(-1);
  assert.deepEqual([fn1.row, fn1.col], [5, 13]);
  assert.deepEqual([LAYOUT_NEXUS61X[4][3].row, LAYOUT_NEXUS61X[4][3].col], [5, 6], 'Space fallback');
  assert.deepEqual([LAYOUT_NEXUS61X[3].at(-1).row, LAYOUT_NEXUS61X[3].at(-1).col], [4, 13], 'right Shift fallback skips col 12');
  assert.deepEqual([LAYOUT_NEXUS61X[2].at(-1).row, LAYOUT_NEXUS61X[2].at(-1).col], [3, 13], 'Enter fallback skips col 12');
});

test('isNexus61XModelAlias mirrors the official NFKC-normalised aliases (nexus61x / 61x)', () => {
  for (const alias of ['Nexus61X', 'Nexus 61X', 'nexus_61-x', '61X', '６１ｘ', 'ＮＥＸＵＳ　６１Ｘ']) {
    assert.equal(isNexus61XModelAlias(alias), true, alias);
  }
  for (const other of ['Nexus 61 Aura', 'Nexus 61X Pro', 'Nexus61XU', 'AE61 Pro', '61', '', null, undefined, 61]) {
    assert.equal(isNexus61XModelAlias(other), false, String(other));
  }
});

test('isNexus61XProfile recognises built-in, ecosystem-derived and alias profiles; rejects other 61-key boards', () => {
  const builtIn = {
    id: 'nexus61x',
    brand: 'Nexus',
    model: 'Nexus61X',
    name: 'Nexus 61X 磁轴键盘',
    shortName: 'Nexus61X',
    layout: 'nexus61x',
    layoutCategory: '61keys',
    totalKeys: 61,
    totalKeyCount: 61,
    vendorId: NEXUS61X_DEVICE.vendorId,
    productId: NEXUS61X_DEVICE.productId,
  };
  assert.equal(isNexus61XProfile(builtIn), true);
  assert.equal(isNexus61XProfile({ ...builtIn, layout: 'nexus61x' }), true);
  assert.equal(isNexus61XProfile({ layoutCategory: 'nexus61x' }), true);
  assert.equal(isNexus61XProfile({ id: 'nexus61x' }), true);
  assert.equal(isNexus61XProfile({ model: 'Nexus61X' }), true);
  assert.equal(isNexus61XProfile({ model: '61x' }), true);

  // 生态库派生的预选 / 手动档案：layout 被 App.jsx 覆写成 '61keys'，只剩 id / model 可识别
  const ecosystemDerived = {
    ...builtIn,
    id: 'nexus_61x',
    model: 'Nexus61X',
    name: 'Nexus 61X 磁轴键盘',
    shortName: 'Nexus 61X 磁轴键盘',
    layout: '61keys',
    layoutCategory: '61keys',
  };
  assert.equal(isNexus61XProfile(ecosystemDerived), true);
  assert.equal(isNexus61XProfile({ id: 'nexus_61x', layout: '61keys' }), true);
  assert.equal(isNexus61XProfile({ model: 'Nexus 61X', layout: '61keys' }), true);

  // 明确不是 61X 的档案
  assert.equal(isNexus61XProfile({ layout: '60keys', layoutCategory: '61keys', totalKeyCount: 61 }), false, 'generic 60%');
  assert.equal(isNexus61XProfile({ id: 'ae61_pro', model: 'AE61 Pro', layout: '60keys', layoutCategory: '61keys', totalKeyCount: 61 }), false, 'AE61 Pro');
  assert.equal(isNexus61XProfile({ id: 'es68', model: 'ES68', layout: '68keys', totalKeys: 68 }), false, 'ES68');
  assert.equal(isNexus61XProfile({ id: 'nexus-61-aura', model: 'Nexus 61 Aura', layout: '60keys', vendorId: 0x1ca6, productId: 0x6a05 }), false, 'Aura is not 61X');
  assert.equal(isNexus61XProfile({ id: 'dv63', model: 'DV63', layout: '64keys' }), false);
  assert.equal(isNexus61XProfile({}), false);
  assert.equal(isNexus61XProfile(null), false);
  assert.equal(isNexus61XProfile(undefined), false);
  assert.equal(isNexus61XProfile('nexus61x'), false);
});

test('exact identity helper: 0x1CA6:0x6A07 only; Aura 0x6A05 and the wider Nexus PID set are not 61X', () => {
  assert.equal(isNexus61XDevice({ vendorId: 0x1ca6, productId: 0x6a07, productName: 'anything' }), true);
  assert.equal(isNexus61XDevice({ vendorId: '0x1CA6', productId: '0x6A07' }), true, 'hex strings are accepted');
  assert.equal(isNexus61XDevice({ vendorId: 0x1ca6, productId: 0x6a05, productName: 'Nexus 61 Aura' }), false);
  for (const pid of [27141, 27145, 27146]) {
    assert.equal(isNexus61XDevice({ vendorId: 7334, productId: pid }), false, `PID ${pid} is only a Nexus candidate, not 61X`);
  }
  assert.equal(isNexus61XDevice({ vendorId: 0x1209, productId: 0x0001, productName: 'Nexus 61X' }), true, 'exact model name');
  assert.equal(isNexus61XDevice({ vendorId: 0x1ca6, productId: 0x300b, productName: 'AE61 Pro' }), false);
});

// ─────────────────────────────────────────────────────────────────────────────
// 接入层（.js）回归：通过 Vite SSR 加载，stub 掉 jszip 与 HID SDK
// ─────────────────────────────────────────────────────────────────────────────
const STUB_MODULES = {
  jszip: 'export default class JSZip { constructor() { this.files = {}; } file() {} folder() { return this; } async generateAsync() { return new Blob(); } }',
  '@sparklinkplayjoy/sdk-keyboard-v2': 'export default class KeyboardSDK { constructor(config) { this.configs = config; } }',
};
const stubPlugin = {
  name: 'nexus61x-layout-test-stubs',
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
const BARE_STUBS = Object.keys(STUB_MODULES).filter((name) => !name.startsWith('.'));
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
        // 不监听端口、不开 HMR / WebSocket / 文件监听、不做依赖预构建：纯内存转换
        // （ws: false 顺带避免多个测试文件并行时争抢 HMR 端口 24678 的 "Port already in use" 噪音）
        server: { middlewareMode: true, hmr: false, ws: false, watch: null },
        appType: 'custom',
        optimizeDeps: { noDiscovery: true },
        css: { postcss: { plugins: [] } },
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

const fakeHidDevice = (vendorId, productId, productName, extra = {}) => ({
  vendorId,
  productId,
  productName,
  collections: [{ usagePage: 0xffb0, usage: 0x01 }],
  opened: false,
  ...extra,
});

test('keyboardLayouts.js resolves the NEXUS61X layout before the generic 61-key branch', async (t) => {
  const server = await getViteServer(t);
  if (!server) return;
  const layouts = await server.ssrLoadModule('/src/constants/keyboardLayouts.js');
  const { LAYOUT_NEXUS61X: reExported, LAYOUT_60, LAYOUT_68, resolveLayoutForProfile } = layouts;

  // Vite SSR 与 Node 原生 import 是两套模块实例，不能比对象身份；结构与内容必须完全一致
  assert.deepEqual(JSON.parse(JSON.stringify(reExported)), JSON.parse(JSON.stringify(LAYOUT_NEXUS61X)), 'keyboardLayouts.js re-exports the .mjs layout data');
  assert.equal(reExported[4].at(-1).id, 'Fn');
  assert.equal(reExported[4].at(-1).label, 'FN1');

  const nexus61xProfile = {
    id: 'nexus61x',
    model: 'Nexus61X',
    name: 'Nexus 61X 磁轴键盘',
    layout: 'nexus61x',
    layoutCategory: '61keys',
    totalKeys: 61,
    totalKeyCount: 61,
    vendorId: 0x1ca6,
    productId: 0x6a07,
  };
  // layout 键含 "61"、总键数也是 61：两条强特征都会把通用分支导向 LAYOUT_60，必须先被 61X 分支接住
  assert.equal(resolveLayoutForProfile({ layout: 'nexus61x' }), reExported);
  assert.equal(resolveLayoutForProfile({ layoutCategory: 'nexus61x' }), reExported);
  assert.equal(resolveLayoutForProfile(nexus61xProfile), reExported);
  assert.equal(resolveLayoutForProfile({ ...nexus61xProfile, layout: '61keys', layoutCategory: '61keys' }), reExported, 'id/model still identify 61X');
  // 生态库派生档案（App.jsx handleApplyProfile / onConnectSpecific 的形状）
  assert.equal(resolveLayoutForProfile({
    id: 'nexus_61x',
    model: 'Nexus61X',
    name: 'Nexus 61X 磁轴键盘',
    shortName: 'Nexus 61X 磁轴键盘',
    layout: '61keys',
    layoutName: 'NEXUS61X 61 键配列 (FN1)',
    maxPollingRate: 1000,
    vendorId: 0x1ca6,
    productId: 0x6a07,
  }), reExported);
  assert.equal(resolveLayoutForProfile({ id: 'nexus_61x', model: 'Nexus61X', layout: 'nexus61x', layoutCategory: '61keys' }), reExported);

  // 其它 61 键机型行为不变
  assert.equal(resolveLayoutForProfile({ id: 'ae61_pro', model: 'AE61 Pro', layout: '60keys', layoutCategory: '61keys', totalKeyCount: 61 }), LAYOUT_60);
  assert.equal(resolveLayoutForProfile({ id: 'sparklink_60', model: 'NearLink 60', layout: '60keys', layoutCategory: '61keys', totalKeyCount: 61 }), LAYOUT_60);
  assert.equal(resolveLayoutForProfile({ layout: '60keys', totalKeyCount: 61 }), LAYOUT_60);
  assert.equal(resolveLayoutForProfile({ id: 'nexus-61-aura', model: 'Nexus 61 Aura', layout: '60keys', layoutCategory: '61keys', totalKeyCount: 61 }), LAYOUT_60, 'Aura is not 61X');
  assert.equal(resolveLayoutForProfile({ id: 'es68', model: 'ES68', layout: '68keys', totalKeys: 68 }), LAYOUT_68);
  assert.equal(resolveLayoutForProfile(undefined), LAYOUT_68);

  assert.equal(layouts.getKeyCountForLayout(LAYOUT_NEXUS61X), 61);
  assert.equal(layouts.getLayoutByKey('nexus61x'), reExported);
  assert.equal(layouts.getLayoutByKey('60'), LAYOUT_60);
  assert.equal(layouts.getLayoutByKey('61'), LAYOUT_60);
  assert.equal(layouts.getLayoutDisplayName(reExported), 'NEXUS61X 61 键配列 (FN1)');
  assert.equal(layouts.getLayoutDisplayName(LAYOUT_60), '60% 经典配列 (61键)');
  assert.ok(layouts.SUPPORTED_KEYBOARD_LAYOUTS.some((item) => item.key === 'nexus61x' && item.layout === reExported && item.keyCount === 61));
});

test('deviceProfiles.js maps 0x1CA6:0x6A07 (or the exact model name) to the NEXUS61X profile', async (t) => {
  const server = await getViteServer(t);
  if (!server) return;
  const profiles = await server.ssrLoadModule('/src/constants/deviceProfiles.js');
  const { analyzeDeviceCapabilities, DEVICE_PROFILES } = profiles;
  const layouts = await server.ssrLoadModule('/src/constants/keyboardLayouts.js');
  const { LAYOUT_NEXUS61X: layout61x, resolveLayoutForProfile } = layouts;

  assert.equal(DEVICE_PROFILES.NEXUS61X.id, 'nexus61x');
  assert.equal(DEVICE_PROFILES.NEXUS61X.layout, 'nexus61x');

  const expected = {
    id: 'nexus61x',
    layout: 'nexus61x',
    totalKeyCount: 61,
    vendorId: 0x1ca6,
    productId: 0x6a07,
  };
  const byVidPid = analyzeDeviceCapabilities({ vendorId: 0x1ca6, productId: 0x6a07, productName: 'Nexus 61X' });
  assert.match(byVidPid.id, /^nexus61x$/);
  for (const [field, value] of Object.entries(expected)) assert.equal(byVidPid[field], value, field);
  // "Nexus 61X" 同时含 "61"：不能落到 60% 通用回退（id sparklink_60）或 AE61 Pro
  assert.notEqual(byVidPid.id, 'sparklink_60');
  assert.notEqual(byVidPid.id, 'ae61_pro');
  assert.equal(resolveLayoutForProfile(byVidPid), layout61x);

  assert.equal(analyzeDeviceCapabilities({ vendorId: 0x1ca6, productId: 0x6a07, productName: 'Nexus61X' }).id, 'nexus61x');
  assert.equal(analyzeDeviceCapabilities({ vendorId: 0x1ca6, productId: 0x6a07, productName: 'Some Chip Name' }).id, 'nexus61x', 'VID:PID wins regardless of name');
  assert.equal(analyzeDeviceCapabilities({ vendorId: 0x1ca6, productId: 0x6a07, productName: '' }).id, 'nexus61x');
  assert.equal(analyzeDeviceCapabilities({ vendorId: 0x1ca6, productId: 0x6a07, productName: 'Nexus 61X', keyCount: 61, sdkRates: ['R1KHz', 'R8KHz'] }).id, 'nexus61x');
  assert.equal(analyzeDeviceCapabilities({ vendorId: 0x1209, productId: 0x0001, productName: 'Nexus 61X' }).id, 'nexus61x', 'exact model name');
  assert.equal(analyzeDeviceCapabilities({ vendorId: 0x1209, productId: 0x0001, productName: '61x' }).id, 'nexus61x', 'exact model alias');

  // 精确身份优先于动态设备库：模拟一条遮蔽 0x1CA6:0x6A07 的注册表条目（仅内存，不持久化）
  const { customDeviceRegistry } = await server.ssrLoadModule('/src/services/customDeviceRegistry.js');
  const shadowKey = `${0x1ca6}:${0x6a07}`;
  assert.equal(customDeviceRegistry.profiles.has(shadowKey), false, 'precondition: nothing shadows 0x1CA6:0x6A07');
  customDeviceRegistry.profiles.set(shadowKey, {
    id: 'fake_dynamic_61x',
    vendorId: 0x1ca6,
    productId: 0x6a07,
    layout: '60keys',
    layoutCategory: '61keys',
    totalKeyCount: 61,
    name: 'Fake dynamic 61X',
    type: 'keyboard',
    isOfficial: false,
  });
  try {
    const shadowed = analyzeDeviceCapabilities({ vendorId: 0x1ca6, productId: 0x6a07, productName: 'Nexus 61X' });
    assert.equal(shadowed.id, 'nexus61x', 'dynamic registry must not override the exact identity');
    assert.equal(resolveLayoutForProfile(shadowed), layout61x);
  } finally {
    customDeviceRegistry.profiles.delete(shadowKey);
  }

  // 不是 61X 的机型不受影响
  assert.notEqual(analyzeDeviceCapabilities({ vendorId: 0x1ca6, productId: 0x6a05, productName: 'Nexus 61 Aura' }).id, 'nexus61x', 'Aura (0x6A05) is not 61X');
  assert.notEqual(analyzeDeviceCapabilities({ vendorId: 0x1ca6, productId: 0x300b, productName: 'AE61 Pro' }).id, 'nexus61x');
  assert.notEqual(analyzeDeviceCapabilities({ vendorId: 0x1ca6, productId: 0x1c24, productName: 'EWEADN ES68 Dawn' }).id, 'nexus61x');
  assert.notEqual(analyzeDeviceCapabilities({ vendorId: 0x1ca6, productId: 0x7a02, productName: 'VICTKONG DV63' }).id, 'nexus61x');
  // 未带精确身份、仅名字含 "61X"/"Nexus 61X" 之外的 60/61 键盘仍走通用回退
  assert.notEqual(analyzeDeviceCapabilities({ vendorId: 0x1209, productId: 0x0002, productName: 'Some 61X-ish board' }).id, 'nexus61x');
});

test('keyboardService.normalizeDeviceList ranks the exact 61X first and attaches the NEXUS61X profile', async (t) => {
  const server = await getViteServer(t);
  if (!server) return;
  const { normalizeDeviceList } = await server.ssrLoadModule('/src/services/keyboardService.js');
  const { DEVICE_PROFILES } = await server.ssrLoadModule('/src/constants/deviceProfiles.js');

  const list = normalizeDeviceList([
    fakeHidDevice(0x1ca6, 0x1c24, 'EWEADN ES68 Dawn'),
    fakeHidDevice(0x1ca6, 0x300b, 'AE61 Pro'),
    fakeHidDevice(0x1ca6, 0x6a07, 'Nexus 61X'),
    // 同一台 61X 的第二个接口集合：应被去重
    fakeHidDevice(0x1ca6, 0x6a07, 'Nexus 61X', { collections: [{ usagePage: 1, usage: 6 }, { usagePage: 0xffb0, usage: 1 }] }),
  ]);
  assert.equal(list.length, 3, 'one entry per physical device');
  assert.equal(list[0].id, '7334:27143', 'exact 61X identity sorts before every keyword model');
  assert.equal(list[0].vendorId, 0x1ca6);
  assert.equal(list[0].productId, 0x6a07);
  assert.equal(list[0].profile.id, 'nexus61x');
  assert.equal(list[0].profile.layout, 'nexus61x');
  assert.equal(list[0].layoutName, DEVICE_PROFILES.NEXUS61X.layoutName);
  assert.equal(list[0].connectionLabel, DEVICE_PROFILES.NEXUS61X.connectionLabel);
  assert.ok(list.every((d) => !('_sortWeight' in d)), 'internal sort weight is stripped');
  // 关键词顺序对其余机型不变：ES68 (index 2) → AE61 (index 3)
  assert.deepEqual(list.slice(1).map((d) => d.productId), [0x1c24, 0x300b]);

  // 没有 productName 时仍凭 VID:PID 命中，并回退到档案的规范名称
  const [nameless] = normalizeDeviceList([fakeHidDevice(0x1ca6, 0x6a07, '')]);
  assert.equal(nameless.profile.id, 'nexus61x');
  assert.equal(nameless.productName, DEVICE_PROFILES.NEXUS61X.name);

  // 型号名精确匹配（VID:PID 不是 0x6A07，但属主 VID 体系故仍在列表内）同样排第一
  const [byName] = normalizeDeviceList([
    fakeHidDevice(0x1ca6, 0x1c24, 'EWEADN ES68 Dawn'),
    fakeHidDevice(0x1ca6, 0x6a09, 'Nexus 61X'),
  ]);
  assert.equal(byName.profile.id, 'nexus61x');
  assert.equal(byName.productId, 0x6a09);

  // Aura / AE61 Pro 不被误判
  const aura = normalizeDeviceList([fakeHidDevice(0x1ca6, 0x6a05, 'Nexus 61 Aura')])[0];
  assert.notEqual(aura.profile.id, 'nexus61x');
  const ae61 = normalizeDeviceList([fakeHidDevice(0x1ca6, 0x300b, 'AE61 Pro')])[0];
  assert.notEqual(ae61.profile.id, 'nexus61x');
});

test('sparklinkEcosystem.js exposes a single nexus_61x product bound to NEXUS61X', async (t) => {
  const server = await getViteServer(t);
  if (!server) return;
  const ecosystem = await server.ssrLoadModule('/src/constants/sparklinkEcosystem.js');
  const { FEATURED_ECOSYSTEM_PRODUCTS, SPARKLINK_ECOSYSTEM_PRODUCTS, findMatchedEcosystemProduct } = ecosystem;
  const { DEVICE_PROFILES } = await server.ssrLoadModule('/src/constants/deviceProfiles.js');
  const { resolveLayoutForProfile, LAYOUT_NEXUS61X: layout61x } = await server.ssrLoadModule('/src/constants/keyboardLayouts.js');

  const entry = FEATURED_ECOSYSTEM_PRODUCTS.find((p) => p.id === 'nexus_61x');
  assert.ok(entry, 'featured ecosystem entry nexus_61x exists');
  assert.equal(entry.brand, 'Nexus');
  assert.equal(entry.model, 'Nexus61X');
  assert.equal(entry.vid, '0x1CA6');
  assert.equal(entry.pid, '0x6A07');
  assert.equal(entry.numericVid, 0x1ca6);
  assert.equal(entry.numericPid, 0x6a07);
  assert.equal(entry.profileId, 'NEXUS61X');
  assert.equal(entry.layout, '61keys');
  assert.equal(DEVICE_PROFILES[entry.profileId]?.id, 'nexus61x', 'profileId points at the built-in NEXUS61X profile');
  assert.equal(
    SPARKLINK_ECOSYSTEM_PRODUCTS.filter((p) => p.numericVid === 0x1ca6 && p.numericPid === 0x6a07).length,
    1,
    'exactly one ecosystem entry claims VID:PID 0x1CA6:0x6A07',
  );

  assert.equal(findMatchedEcosystemProduct(0x1ca6, 0x6a07, 'Nexus 61X')?.id, 'nexus_61x');
  assert.equal(findMatchedEcosystemProduct('0x1CA6', '0x6A07', '')?.id, 'nexus_61x');
  assert.notEqual(findMatchedEcosystemProduct(0x1ca6, 0x6a05, 'Nexus 61 Aura')?.id, 'nexus_61x', 'Aura is not the 61X product');

  // 由生态库条目派生的预选档案（App.jsx handleApplyProfile 的形状）必须解析到 61X 配列
  const base = DEVICE_PROFILES[entry.profileId];
  const derived = {
    ...base,
    id: entry.id,
    model: entry.model,
    name: entry.name,
    shortName: entry.name,
    layout: entry.layout || base.layout,
    layoutName: entry.layoutName || base.layoutName,
    maxPollingRate: entry.maxPollingRate || base.maxPollingRate,
    vendorId: entry.numericVid,
    productId: entry.numericPid,
  };
  assert.equal(resolveLayoutForProfile(derived), layout61x);
});
