import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { WRITE_METHOD_NAMES, NON_WRITE_METHOD_NAMES } from '../src/services/readOnlyGuard.mjs';
import { buildUpperAddressMatrix, sliceUpperAddressMatrix } from '../src/constants/nexus61xLighting.mjs';

// 真实 service + 内存固件。写应答可以回显成功，但不一定已保存。
let server, service, sdk, frames, upper, saved, flags, intercept;
const color = { R: 1, G: 2, B: 3 };
const stubs = {
  '@sparklinkplayjoy/sdk-keyboard-v2': `export default class SDK {
    on() {} closeDevice() {} sendCustomProtocol(...args) { return this.exchange(...args); }
  }`,
  jszip: 'export default class JSZip {}',
};
before(async t => {
  t.mock.getter(globalThis, 'navigator', () => ({})); // 连监听器也不接触宿主的 WebHID。
  server = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)), configFile: false, logLevel: 'error',
    server: { middlewareMode: true, hmr: false, ws: false, watch: null }, appType: 'custom',
    optimizeDeps: { noDiscovery: true }, css: { postcss: { plugins: [] } }, ssr: { noExternal: Object.keys(stubs) },
    plugins: [{ name: 'offline-aura', enforce: 'pre',
      resolveId(id) { if (Object.hasOwn(stubs, id)) return `\0offline:${id}`; },
      load(id) { if (id.startsWith('\0offline:')) return stubs[id.slice(9)]; },
    }],
  });
  ({ keyboardService: service } = await server.ssrLoadModule('/src/services/keyboardService.js'));
  sdk = service.initSDK(); // 仅构造桩，同时安装 SOCD 面板使用的发送出口。
});
after(async () => { await server?.close(); });
beforeEach(() => {
  service.connected = true; service.readOnly = false; service.device = { vendorId: 7334, productId: 27143 };
  frames = []; upper = []; flags = { 3: 1, 4: 0, 5: 0 }; intercept = null;
  saved = Array.from({ length: 6 }, () => new Uint8Array(56));
  sdk.setLightingCustom = async data => { upper.push(data); return [Promise.resolve(true)]; };
  sdk.setLightingDirectDrive = () => assert.fail('unexpected DirectDrive write');
  sdk.getDoubleLighting = async () => ({ doubleLighting: 1 });
  sdk.getLightingArea = async () => ({ areas: [{ rows: 6, cols: 14 }, { rows: 1, cols: 25 }] });
  sdk.exchange = async (frame, parseResult) => {
    const request = Uint8Array.from(frame);
    frames.push(request);
    const reply = request.slice();
    const [, , rw, id, , sub, row] = request;
    if (id === 6) {
      if (sub === 5) reply.set([2, flags[5], 1, 0, 0, 1, 14, 6, 84, 0, 14, 6, 21, 1], 7);
      if (sub === 3 && rw === 2) saved[row] = request.slice(7, 63);
      if (sub === 3 && rw === 1) reply.set(saved[row], 7);
      if (sub === 4) reply.set([row, 10, 20, 42], 7);
    } else if (request[0] === 10) {
      if (rw === 2) flags[id] = request[4];
      reply[4] = flags[id];
    }
    intercept?.(request, reply);
    return parseResult ? parseResult(reply) : reply;
  };
});

const signature = f => [f[2], f[3], f[5], f[6]];
const rows = Array.from({ length: 6 }, (_, i) => i);
const lowerSequence = rows.flatMap(row => [1, 2, 1].map(rw => [rw, 6, 3, row]));

test('all 61X getters including full state and diagnostics use read frames in read-only mode', async () => {
  service.readOnly = true;
  const names = ['getNexus61xLightingCapabilities', 'getLowerLightingBase', 'getLowerLightingPalette',
    'getLowerLightingCorrection', 'getLowerLightingSaved', 'getLowerLightingDisplay', 'getLowerLightingState',
    'getNexus61xDualColorState', 'getNexus61xBottomSync', 'getNexus61xFnHint'];
  for (const name of names) {
    assert.ok(NON_WRITE_METHOD_NAMES.includes(name), name);
    const start = frames.length;
    const result = await service[name]();
    assert.ok(result, name);
    assert.ok(frames.length > start, name);
    if (name === 'getLowerLightingState') {
      assert.equal(result.saved.length, 6);
      assert.equal(result.display.length, 6);
      assert.deepEqual(result.display[5][0], { R: 20, G: 10, B: 5, flag: 42 });
      assert.deepEqual(frames.slice(start).map(signature), [5, 0, 1, 2].map(n => [1, 6, n, 0])
        .concat([3, 4].flatMap(n => rows.map(row => [1, 6, n, row]))));
    }
  }
  const summary = await service._probeNexus61xLightingSummary();
  assert.deepEqual(summary.dualColor, { enabled: false });
  assert.equal(summary.lowerLampCapabilities.effects, 21);
  assert.ok(frames.every(f => f[0] === 10 && f[1] === 1 && f[2] === 1));
});

test('all lighting writers block before any SDK call, including composite/clear', async () => {
  const names = ['setLowerLightingBase', 'setLowerLightingPalette', 'setLowerLightingCorrection',
    'setLowerLightingCustomPacket', 'setNexus61xUpperCustomLighting', 'setNexus61xLowerCustomLightingDirectDrive',
    'setNexus61xDualColorEnabled', 'setNexus61xBottomSyncEnabled', 'setNexus61xFnHintEnabled',
    'applyNexus61xLowerSolidColor', 'clearNexus61xLowerSolidColor', 'applyNexus61xDualColorSolid'];
  service.readOnly = true;
  for (const name of names) {
    assert.ok(WRITE_METHOD_NAMES.includes(name), name);
    assert.equal(await service[name](), false, name);
  }
  assert.deepEqual([frames.length, upper.length], [0, 0]);
});

test('transport checks actual header even for a mislabeled getter and direct SDK SOCD writes/clears', async () => {
  service.readOnly = true;
  for (const header of [[10, 1, 2, 6, 1, 0], [10, 1, 2, 5], [10, 1, 2, 99], [6, 2, 3, 4, 10], [6, 2, 3, 4, 0]]) {
    const frame = new Uint8Array(64); frame.set(header);
    await assert.rejects(service._sendNexus61xPrivate(frame, { rw: 1, methodName: 'getLowerLightingBase' }), { code: 'READ_ONLY' });
    await assert.rejects(sdk.sendCustomProtocol(frame), { code: 'READ_ONLY' });
  }
  assert.equal(frames.length, 0);
  await sdk.sendCustomProtocol(Uint8Array.of(6, 1, 3, 4));
  assert.equal(frames.length, 1);
});

test('Aura flags use the write echo for id 3/4 and a separate device read for id 5', async () => {
  for (const [id, set, get] of [[3, 'setNexus61xBottomSyncEnabled', 'getNexus61xBottomSync'],
    [4, 'setNexus61xFnHintEnabled', 'getNexus61xFnHint'], [5, 'setNexus61xDualColorEnabled', 'getNexus61xDualColorState']]) {
    for (const enabled of [true, false]) {
      frames.length = 0;
      assert.deepEqual(await service[set](enabled), { enabled });
      assert.deepEqual([...frames[0].slice(0, 5)], [10, 1, 2, id, +enabled]);
      assert.deepEqual(frames.map(f => f[2]), id === 5 ? [2, 1] : [2]);
      assert.deepEqual(await service[get](), { enabled });
    }
    intercept = (f, reply) => { if (f[2] === (id === 5 ? 1 : 2)) reply[4] = 0; };
    await assert.rejects(service[set](true), id === 5 ? /设备未确认双灯异色设置，请刷新后重试/ : /设备未确认/);
    intercept = null;
  }
});

test('lower solid and clear verify each saved row in read/write/read order', async () => {
  for (const [name, bgra] of [['applyNexus61xLowerSolidColor', [3, 2, 1, 255]], ['clearNexus61xLowerSolidColor', [0, 0, 0, 0]]]) {
    frames.length = 0;
    await service[name](color);
    assert.deepEqual(frames.map(signature), lowerSequence);
    for (const frame of frames.filter(f => f[2] === 2)) assert.deepEqual([...frame.slice(7, 63)], Array(14).fill(bgra).flat());
  }
});

test('composite verifies switch and lower rows before sending the upper matrix in the 6×21 address space', async () => {
  const result = await service.applyNexus61xDualColorSolid({ upperColor: color, lowerColor: { R: 127, G: 8, B: 40 } });
  assert.deepEqual(result, { dualColorEnabled: true, lowerPackets: 6, upper: true });
  assert.deepEqual(frames.map(signature), [[1, 6, 5, 0], [2, 5, 0, 0], [1, 5, 0, 0], ...lowerSequence]);
  assert.deepEqual([...saved[5].slice(-4)], [40, 8, 127, 255]);
  assert.equal(upper.length, 1);
  const blank = { R: 0, G: 0, B: 0, isCustom: false };
  assert.deepEqual(upper[0].data, Array.from({ length: 6 }, () => [...Array(14).fill({ ...color, isCustom: true }), ...Array(7).fill(blank)]));
  // 最底排（地址行 5）首格在摊平后的第 106 个灯位：超出 6×14 摊平的 84 个，真机上这正是「下面两排不变色」的原因。
  assert.deepEqual(upper[0].data.flat()[105], { ...color, isCustom: true });
  frames.length = 0;
  await service.applyNexus61xDualColorSolid({ upperColor: color, lowerColor: color, enableDualColor: false });
  assert.deepEqual(frames.map(signature), [[1, 6, 5, 0], ...lowerSequence]);
});

test('an Error packet result fails the upper write like a false one', async () => {
  flags[5] = 1;
  sdk.setLightingCustom = async () => [Promise.resolve(new Error('timeout')), Promise.resolve(true)];
  assert.equal(await service.applyNexus61xDualColorSolid({ upperColor: color, lowerColor: color }), false);
  sdk.setLightingCustom = async () => new Error('sync failure');
  assert.equal(await service.setNexus61xUpperCustomLighting([[color]]), false);
  assert.equal(await service.setNexus61xUpperCustomLighting(null), false);
});

test('upper address helpers use a 21-column stride and the getter slices the 6×21 readback', async () => {
  const custom = { ...color, isCustom: true };
  const blank = { R: 0, G: 0, B: 0, isCustom: false };
  // 逻辑 6×14：只在最底排首格（电气行 5、列 0）放自定义色
  const logical = Array.from({ length: 6 }, (_, r) => Array.from({ length: 14 }, (_, c) => (r === 5 && c === 0 ? custom : blank)));
  const address = buildUpperAddressMatrix(logical);
  assert.equal(address.length, 6);
  assert.ok(address.every(row => row.length === 21));
  assert.deepEqual(address.flat().flatMap((s, i) => (s.isCustom ? [i] : [])), [105]);
  assert.deepEqual(sliceUpperAddressMatrix(address), logical);
  assert.deepEqual(sliceUpperAddressMatrix(address.flat()), logical, '分组方式不影响取回结果');
  const small = buildUpperAddressMatrix([[custom, { ...custom, isCustom: 'yes' }, null]]);
  assert.deepEqual(small[0].slice(0, 3), [custom, { ...color, isCustom: false }, blank], 'isCustom 只认严格的 true');
  assert.deepEqual(small[0].slice(3), Array(18).fill(blank));
  assert.deepEqual(small[5], Array(21).fill(blank));

  sdk.getLightingCustom = async ({ area, rows, cols }) => { assert.deepEqual([area, rows, cols], ['Keyboard', 6, 21]); return address; };
  assert.deepEqual(await service.getNexus61xUpperCustomLighting(), logical);
  sdk.getLightingCustom = async () => [[{ R: 1 }]];
  assert.equal(await service.getNexus61xUpperCustomLighting(), null);
  service.readOnly = true;
  sdk.getLightingCustom = async () => address;
  assert.deepEqual(await service.getNexus61xUpperCustomLighting(), logical, '只读模式仍可读回');
});

test('a failed upper SDK packet prevents a successful composite summary', async () => {
  flags[5] = 1;
  sdk.setLightingCustom = async () => [Promise.resolve(true), Promise.resolve(false)];
  const result = await service.applyNexus61xDualColorSolid({ upperColor: color, lowerColor: color });
  assert.equal(result, false);
  assert.deepEqual(frames.map(signature), [[1, 6, 5, 0], ...lowerSequence]);
});

test('capability gates and saved readback mismatches stop the composite before any upper write', async () => {
  const colors = { upperColor: color, lowerColor: color };
  await assert.rejects(service.applyNexus61xDualColorSolid({ ...colors, enableDualColor: false }), { code: 'FIRMWARE_V12_UNSUPPORTED' });
  intercept = (f, reply) => { if (f[5] === 5) reply[7] = 1; };
  await assert.rejects(service.applyNexus61xDualColorSolid(colors), { code: 'FIRMWARE_V12_UNSUPPORTED' });
  assert.ok(frames.every(f => f[2] === 1));
  flags[5] = 1;
  intercept = (f, reply) => { if (f[5] === 3 && f[2] === 1 && saved[0][3]) reply[62] ^= 1; };
  await assert.rejects(service.applyNexus61xDualColorSolid(colors), /下灯逐灯配色回读不一致，请刷新灯光/);
  assert.equal(frames.filter(f => f[2] === 2).length, 1);
  assert.equal(upper.length, 0);
});

test('switching to read-only or replacing the device during a row read aborts before writing', async () => {
  intercept = () => { service.readOnly = true; };
  await assert.rejects(service.applyNexus61xLowerSolidColor(color), { code: 'READ_ONLY' });
  service.readOnly = false;
  intercept = () => { service.device = {}; };
  await assert.rejects(service.applyNexus61xLowerSolidColor(color), { code: 'NO_DEVICE' });
  assert.ok(frames.every(f => f[2] === 1));
});

test('resolved 61X profile exposes the six measured performance-tab rate options', async () => {
  const { analyzeDeviceCapabilities } = await server.ssrLoadModule('/src/constants/deviceProfiles.js');
  const profile = analyzeDeviceCapabilities(service.device);
  const rates = [8000, 4000, 2000, 1000, 500, 250];
  assert.deepEqual(profile.supportedPollingRates, rates);
  assert.equal(profile.maxPollingRate, 8000);
  assert.deepEqual(profile.availableRateOptions.map(r => r.val), rates);
});

// 官方驱动写灯光后从不调 GFSParamSave（只有 Performance / HigherKey / Layout / Macro 才保存）。
// 真机实测：连续的灯光保存命令之后设备停止应答配置命令。
test('NEXUS61X never persists lighting: no GFSParamSave after lighting writes or from saveCustomLighting', async () => {
  const saves = [];
  sdk.GFSParamSave = async key => { saves.push(key); return { key }; };
  sdk.setLightingBase = async ({ data }) => data;
  sdk.setLightingPalette = async ({ data }) => data;
  assert.ok(await service.setLightingBase('Keyboard', 6, 100, 100, 'DoubleLighting', { open: 'Open' }));
  assert.ok(await service.setLightingPalette('Keyboard', [{ R: 100, G: 6, B: 3, H: 100 }]));
  assert.equal(await service.saveCustomLighting(), false);
  assert.equal(await service.paramSave('Lighting'), false);
  assert.equal(await service.paramSave({ key: 'Lighting' }), false);
  assert.deepEqual(saves, []);
  await service.paramSave('Performance');
  await service.paramSave('HigherKey');
  await service.paramSave('Layout');
  await service.paramSave('Macro');
  assert.deepEqual(saves, ['Performance', 'HigherKey', 'Layout', 'Macro']);
});

test('other keyboards keep the upstream lighting auto-save', async () => {
  const saves = [];
  sdk.GFSParamSave = async key => { saves.push(key); return { key }; };
  sdk.setLightingBase = async ({ data }) => data;
  sdk.setLightingPalette = async ({ data }) => data;
  service.device = { vendorId: 0x1CA6, productId: 27141 }; // Aura：不是 61X
  service.deviceInfo = { name: 'Nexus Aura' };
  assert.ok(await service.setLightingBase('Keyboard', 6, 100, 100, 'SingleLighting'));
  assert.ok(await service.setLightingPalette('Keyboard', [{ R: 1, G: 2, B: 3 }]));
  assert.ok(await service.saveCustomLighting());
  // 上游两处自动保存传对象 { key }，saveCustomLighting 经 paramSave 传字符串
  assert.deepEqual(saves.map(k => (typeof k === 'string' ? k : k.key)), ['Lighting', 'Lighting', 'Lighting']);
});
