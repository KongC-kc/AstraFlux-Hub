import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import {
  SparkLinkHidSession, buildSessionFrame, deriveAnswer, getSparkLinkSession,
  isSessionDevice, withSparkLinkSession,
} from '../src/services/sparklinkSession.mjs';

const frame = (...bytes) => {
  const result = new Uint8Array(64);
  result.set(bytes);
  return result;
};
const challenge = frame(10, 3, 0xe4, 0x14, 0x34, 0x9e);
const answer = frame(10, 4, 0xad, 0xba, 0x72, 0xe3);
const info = frame(1, 2);
const heartbeat = frame(10, 5);
const business = frame(6, 1, 3, 4);
const authenticated = { authenticated: true, authenticationRequired: true, legacy: false, recovery: false, challengeSeen: true };

function normalReply(request) {
  if (request[0] === 10 && request[1] === 3) return challenge;
  if (request[0] === 10 && request[1] === 4) return frame(10, 4, 0);
  if (request[0] === 10 && request[1] === 5) return frame(10, 5, 0, 1);
  return request;
}

// 所有 I/O 仅经此内存对象。DataView 带非零偏移，暴露误读整个底层缓冲区的实现。
class MemoryHid extends EventTarget {
  vendorId = 7334;
  productId = 27143;
  collections = [{ usagePage: 65456, usage: 1 }];
  id = 'test-hid';
  productName = 'Nexus 61X';
  opened = true;
  frames = [];
  reply = normalReply;

  async open() { this.opened = true; }
  async close() { this.opened = false; }

  emitReport(bytes, reportId = 0) {
    const backing = new Uint8Array(bytes.length + 4);
    backing.set(bytes, 2);
    const data = new DataView(backing.buffer, 2, bytes.length);
    this.dispatchEvent(Object.assign(new Event('inputreport'), { reportId, data, device: this }));
    return data;
  }

  async sendReport(reportId, bytes) {
    assert.equal(reportId, 0);
    const request = Uint8Array.from(bytes);
    this.frames.push(request);
    const reply = this.reply(request);
    if (reply) queueMicrotask(() => this.emitReport(reply));
  }
}

function captureHeartbeat(t) {
  const active = new Map();
  t.mock.method(globalThis, 'setInterval', (fn, ms) => {
    const id = { unref() {} };
    active.set(id, { fn, ms });
    return id;
  });
  t.mock.method(globalThis, 'clearInterval', id => active.delete(id));
  return active;
}

function fixture(t, changes = {}) {
  const device = Object.assign(new MemoryHid(), changes);
  const sendData = t.mock.fn(async () => Uint8Array.of(7));
  const sendDataNoResponse = t.mock.fn(async () => {});
  const deviceBase = { sendData, sendDataNoResponse, hidService: { device, hidDevices: {} } };
  const initResult = { id: device.id, data: device };
  const sdk = {
    deviceBase, init: async () => initResult, closeDevice: t.mock.fn(async () => {}),
  };
  const proxy = withSparkLinkSession(sdk, () => {});
  t.after(() => proxy.closeDevice());
  return { device, sdk, proxy, deviceBase, initResult, sendData, sendDataNoResponse };
}

const headers = device => device.frames.map(f => [...f.slice(0, 2)]);

test('answer vector and session frame byte order match the wire format', () => {
  assert.equal(deriveAnswer(0x9e3414e4), 0xe372baad);
  assert.deepEqual(buildSessionFrame(4, 0xe372baad), answer);
  assert.deepEqual(buildSessionFrame(3), frame(10, 3));
});

test('device selection requires the VID, a listed PID and the matching collection pair', () => {
  const d = new MemoryHid();
  for (const productId of [27141, 27143, 27145, 27146]) {
    assert.equal(isSessionDevice({ ...d, productId }), true);
  }
  for (const changes of [ { vendorId: 12 }, { productId: 27144 }, { collections: [] },
    { collections: [{ usagePage: 65456, usage: 2 }, { usagePage: 1, usage: 1 }] },
  ]) assert.equal(isSessionDevice({ ...d, ...changes }), false);
});

test('nonmatching devices keep their SDK transports and produce no session traffic', async t => {
  for (const changes of [{ vendorId: 12 }, { collections: [] }]) {
    const { proxy, initResult, device, deviceBase, sendData, sendDataNoResponse } = fixture(t, changes);
    assert.strictEqual(await proxy.init(device.id), initResult);
    assert.ok(!getSparkLinkSession(proxy));
    assert.strictEqual(deviceBase.sendData, sendData);
    assert.strictEqual(deviceBase.sendDataNoResponse, sendDataNoResponse);
    assert.deepEqual(device.frames, []);
  }
});

test('successful init authenticates, serializes business frames and drops the heartbeat on close', async t => {
  const intervals = captureHeartbeat(t);
  const { proxy, device, deviceBase, sendData, sendDataNoResponse } = fixture(t);
  await proxy.init(device.id);
  const session = getSparkLinkSession(proxy);
  assert.equal(session.authenticated, true);
  assert.deepEqual(device.frames, [info, frame(10, 3), answer]);
  const [{ fn, ms }] = [...intervals.values()];
  assert.equal(ms, 1000);
  await fn();
  await nextTurn();
  assert.deepEqual(device.frames.at(-1), heartbeat);

  const first = frame(6, 1, 1), second = frame(6, 1, 2);
  const result = await deviceBase.sendData([first, second]);
  assert.deepEqual(result, first);
  assert.deepEqual(device.frames.slice(-2), [first, second]);
  await deviceBase.sendDataNoResponse(business);
  assert.deepEqual(device.frames.at(-1), business);
  assert.equal(sendData.mock.callCount() + sendDataNoResponse.mock.callCount(), 0);

  await proxy.closeDevice();
  assert.equal(session.stopped, true);
  assert.equal(intervals.size, 0);
  assert.strictEqual(deviceBase.sendData, sendData);
  assert.strictEqual(deviceBase.sendDataNoResponse, sendDataNoResponse);
});

test('send accepts only matching headers, report ID and 64-byte DataViews, and owns the reply bytes', async t => {
  captureHeartbeat(t);
  const device = new MemoryHid();
  const session = new SparkLinkHidSession({ getDevice: () => device, assertAccess() {}, afterResponse() {} });
  t.after(() => session.stop());
  await session.start(true);
  const expected = frame(6, 1, 42);
  let view;
  device.reply = () => {
    device.emitReport(frame(6, 1, 90), 1);
    device.emitReport(frame(6, 1, 91).slice(0, 63));
    device.emitReport(frame(6, 2, 92));
    device.emitReport(frame(5, 1, 93));
    view = device.emitReport(expected);
  };
  const response = await session.send(business);
  view.setUint8(2, 99);
  assert.deepEqual(response, expected);
});

test('a bad heartbeat triggers fresh authentication without replaying business commands', async t => {
  const intervals = captureHeartbeat(t);
  const { proxy, device } = fixture(t);
  await proxy.init(device.id);
  device.reply = request => request[1] === 5 ? frame(10, 5, 0xff, 0xff) : normalReply(request);
  const start = device.frames.length;
  await [...intervals.values()][0].fn();
  await nextTurn();
  assert.deepEqual(device.frames.slice(start), [heartbeat, frame(10, 3), answer]);
  assert.equal(getSparkLinkSession(proxy).authenticated, true);
});

test('a lost business reply reauthenticates but rejects the original request once', async t => {
  captureHeartbeat(t);
  const { proxy, device, deviceBase } = fixture(t);
  await proxy.init(device.id);
  device.reply = request => request[0] === business[0] ? null : normalReply(request);
  const start = device.frames.length;
  await assert.rejects(deviceBase.sendData(business), { name: 'SessionTimeoutError' });
  assert.deepEqual(device.frames.slice(start), [business, frame(10, 3), answer]);
});

for (const status of [1, 2]) {
  test(`authentication rejection ${status} exhausts retries and restores both SDK methods`, async t => {
    const intervals = captureHeartbeat(t);
    const { device, proxy, deviceBase, sendData, sendDataNoResponse } = fixture(t);
    device.reply = request => request[1] === 4 ? frame(10, 4, status) : normalReply(request);
    await assert.rejects(proxy.init(device.id), { name: 'AuthenticationError' });
    assert.deepEqual(device.frames, [info, ...Array.from({ length: 3 }, () => [frame(10, 3), answer]).flat()]);
    assert.strictEqual(deviceBase.sendData, sendData);
    assert.strictEqual(deviceBase.sendDataNoResponse, sendDataNoResponse);
    assert.equal(intervals.size, 0);
  });
}

for (const mode of ['echo', 'silence']) {
  test(`legacy probe after ${mode} preserves SDK transport results and timeout arguments`, async t => {
    const intervals = captureHeartbeat(t);
    const { proxy, device, deviceBase, sendData, sendDataNoResponse } = fixture(t);
    device.reply = request => {
      if (request[0] === 10 && request[1] === 3) return mode === 'echo' ? request : null;
      if (request[0] === 2 && request[1] === 3) return frame(2, 3, 1, 9);
      return request;
    };
    await proxy.init(device.id);
    assert.equal(getSparkLinkSession(proxy).legacy, true);
    assert.deepEqual(device.frames.at(-1), frame(2, 3, 1));
    if (mode === 'silence') assert.equal(headers(device).filter(([a,b]) => a === 10 && b === 3).length, 3);
    assert.equal(intervals.size, 0);
    const count = device.frames.length;
    assert.deepEqual(await deviceBase.sendData(business, 127), Uint8Array.of(7));
    await deviceBase.sendDataNoResponse(business);
    assert.deepEqual(sendData.mock.calls.at(-1).arguments, [business, 127]);
    assert.deepEqual(sendDataNoResponse.mock.calls.at(-1).arguments, [business]);
    assert.equal(device.frames.length, count);
  });
}

test('recovery allows only the original single device-info read', async t => {
  const intervals = captureHeartbeat(t);
  const { proxy, device, deviceBase, sendData, sendDataNoResponse } = fixture(t);
  device.reply = () => { const response = info.slice(); response[16] = 255; return response; };
  await proxy.init(device.id);
  assert.equal(getSparkLinkSession(proxy).recovery, true);
  assert.deepEqual(device.frames, [info]);
  assert.equal(intervals.size, 0);
  assert.deepEqual(await deviceBase.sendData(info), Uint8Array.of(7));
  for (const request of [business, [info, business]]) {
    await assert.rejects(async () => deviceBase.sendData(request));
  }
  await assert.rejects(async () => deviceBase.sendDataNoResponse(info));
  assert.equal(sendData.mock.callCount(), 1);
  assert.equal(sendDataNoResponse.mock.callCount(), 0);
  assert.deepEqual(device.frames, [info]);
});

// 用虚拟模块代替 SDK 本身，保留 keyboardService.initSDK / autoConnect / 诊断链路。
async function loadService(t, device) {
  const stubId = '\0session-test-sdk';
  const sdkPackage = '@sparklinkplayjoy/sdk-keyboard-v2';
  const server = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)), configFile: false, logLevel: 'error',
    server: { middlewareMode: true, hmr: false, ws: false, watch: null }, appType: 'custom',
    optimizeDeps: { noDiscovery: true }, css: { postcss: { plugins: [] } },
    ssr: { noExternal: [sdkPackage] },
    plugins: [{ name: 'offline-session-sdk', enforce: 'pre',
      resolveId(id) { if (id === sdkPackage) return stubId; },
      load(id) { if (id === stubId) return 'export default globalThis.__sessionTestSdk;'; },
    }],
  });
  t.after(() => server.close());
  const readInfo = t.mock.fn(async () => ({ appVersion: '1.0.0.0', runModeVersion: 0 }));
  class MemorySdk {
    deviceBase = { hidService: { hidDevices: {} }, async sendData() { return info; }, async sendDataNoResponse() {} };
    on() {}
    async closeDevice() {}
    async getDevices() { return [device]; }
    async init(id) { return { id, data: device }; }
    getDevicesInfo = readInfo;
    async getDeviceProtocol() { return { version: 1 }; }
    async getDeviceFeature() { return {}; }
    async sendCustomProtocol(request, parse, timeout) {
      const result = await this.deviceBase.sendData(request, timeout);
      return parse ? parse(result) : result;
    }
  }
  Object.defineProperty(globalThis, '__sessionTestSdk', { configurable: true, value: MemorySdk });
  t.after(() => { delete globalThis.__sessionTestSdk; });
  t.mock.getter(globalThis, 'navigator', () => ({}));
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  const { keyboardService: service } = await server.ssrLoadModule('/src/services/keyboardService.js');
  service.readOnly = true;
  t.after(() => service.closeDevice());
  return { service, readInfo };
}

function whenReadbackFinishes(t, service) {
  const { promise, resolve } = Promise.withResolvers();
  const unsubscribe = service.subscribe(() => {
    const snapshot = service.getDiagnostics();
    if (snapshot && ['done', 'error', 'abandoned'].includes(snapshot.readback)) resolve(snapshot);
  });
  t.after(unsubscribe);
  return promise;
}

test('read-only service authenticates, rejects writes before I/O and publishes detached session snapshots', { timeout: 5000 }, async t => {
  const device = new MemoryHid();
  device.productId = 27141;
  device.productName = 'test keyboard';
  const { service } = await loadService(t, device);
  captureHeartbeat(t);
  const completed = whenReadbackFinishes(t, service);
  assert.equal(await service.autoConnect(device), true);
  const connected = service.getDiagnostics();
  assert.deepEqual(connected.session, authenticated);
  assert.equal(connected.readOnly, true);
  assert.deepEqual(device.frames.slice(0, 3), [info, frame(10, 3), answer]);
  connected.session.authenticated = false;
  assert.equal(service.getDiagnostics().session.authenticated, true);

  const finalSnapshot = await completed;
  assert.equal(finalSnapshot.readback, 'done');
  assert.deepEqual(finalSnapshot.session, authenticated);
  const before = device.frames.length;
  assert.equal(await service.setKeycode({ row: 1, col: 1, keycode: 4 }), false);
  await assert.rejects(service.sdk.sendCustomProtocol(frame(6, 2, 3, 4)), { code: 'READ_ONLY' });
  assert.equal(device.frames.length, before);
});

for (const [status, reason] of [[1, 'KEY 校验错误'], [2, '没有有效随机数']]) {
  test(`opened device with auth refusal ${status} publishes its reason and stops background reads`, async t => {
    const device = new MemoryHid();
    device.reply = req => req[1] === 4 ? frame(10, 4, status) : normalReply(req);
    const { service, readInfo } = await loadService(t, device);
    const states = [];
    t.after(service.subscribe(state => states.push(state)));
    await service.autoConnect(device);
    await nextTurn();
    assert.equal(service.device, device);
    assert.equal(service.connected, true);
    const state = service.getFirmwareState();
    assert.equal(state.configResponsive, false);
    assert.match(state.message, new RegExp(`状态\\s*${status}`));
    assert.ok(state.message.includes(reason), state.message);
    assert.ok(states.some(s => s.device === device && s.firmwareState?.message === state.message));
    assert.equal(readInfo.mock.callCount(), 0);
    assert.deepEqual(headers(device), [[1,2], [10,3], [10,4], [10,3], [10,4], [10,3], [10,4]]);
  });
}

test('a recovery report gates configuration even when SDK version information looks healthy', { timeout: 5000 }, async t => {
  const device = new MemoryHid();
  device.reply = () => { const response = info.slice(); response[16] = 255; return response; };
  const { service } = await loadService(t, device);
  const completed = whenReadbackFinishes(t, service);
  assert.equal(await service.autoConnect(device), true);
  assert.equal(service.getDiagnostics().session.recovery, true);
  const snapshot = await completed;
  assert.equal(snapshot.firmwareRecovery, true);
  assert.equal(snapshot.session.recovery, true);
  assert.equal(service.getFirmwareState().firmwareRecovery, true);
  assert.deepEqual(device.frames, [info]);
});

test('both diagnostics stages expose null session for a plain SDK connection', { timeout: 5000 }, async t => {
  const device = Object.assign(new MemoryHid(), { productId: 0x300b, productName: 'AE61 Pro' });
  const { service } = await loadService(t, device);
  const completed = whenReadbackFinishes(t, service);
  assert.equal(await service.autoConnect(device), true);
  assert.equal(service.getDiagnostics().session, null);
  assert.equal((await completed).session, null);
  assert.deepEqual(device.frames, []);
});
