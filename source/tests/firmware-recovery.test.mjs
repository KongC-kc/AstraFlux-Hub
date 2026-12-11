import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { classifyFirmwareState, firmwareStateMessage, isFirmwareConfigReady } from '../src/constants/firmwareRecovery.mjs';
import { NON_WRITE_METHOD_NAMES, WRITE_METHOD_NAMES } from '../src/services/readOnlyGuard.mjs';

const normal = { productId: 27143, appVersion: '0.0.6.0', runModeVersion: 1, protocolOk: true, configResponsive: true };
const recoveryText = '设备处于固件恢复模式（固件 0.0.5.0）。请先用官方网页驱动（nexusgame.cn）刷入对应型号固件，完成后重新连接。';
const unresponsiveText = '设备已连接，但不应答配置命令（固件 0.0.6.0）。请用官方驱动检查或更新固件后重试。';

test('run mode 255 is a recovery marker regardless of PID, version or probe outcome', () => {
  for (const configResponsive of [true, false]) {
    const state = classifyFirmwareState({ ...normal, productId: 27141, appVersion: null, runModeVersion: 255, configResponsive });
    assert.equal(state.firmwareRecovery, true);
    assert.equal(state.configResponsive, configResponsive);
    assert.equal(state.appVersion, null);
    assert.match(state.message, /固件 未知/);
    assert.equal(isFirmwareConfigReady(state), false);
  }
});

test('only exact PID 27143 plus 0.0.5.0 identifies the known Nexus recovery image', () => {
  const state = classifyFirmwareState({ ...normal, appVersion: '0.0.5.0', configResponsive: false });
  assert.equal(state.firmwareRecovery, true, 'known firmware takes precedence over a failed probe');
  assert.equal(state.appVersion, '0.0.5.0');
  assert.equal(state.message, recoveryText);
  for (const overrides of [
    { productId: 27141, appVersion: '0.0.5.0' }, { appVersion: '0.0.5.1' },
    { appVersion: 'v0.0.5.0' }, { appVersion: null }, { runModeVersion: '255' },
  ]) {
    const other = classifyFirmwareState({ ...normal, ...overrides });
    assert.equal(other.firmwareRecovery, false);
    assert.equal(other.configResponsive, true);
    assert.equal(isFirmwareConfigReady(other), true);
  }
});

test('no config response is inconclusive, regardless of protocol response; a protocol failure alone is not recovery', () => {
  for (const protocolOk of [true, false]) {
    const state = classifyFirmwareState({ ...normal, protocolOk, configResponsive: false });
    assert.equal(state.firmwareRecovery, null);
    assert.equal(state.configResponsive, false);
    assert.equal(state.reason, '设备不应答配置命令');
    assert.equal(state.message, unresponsiveText);
    assert.equal(isFirmwareConfigReady(state), false);
    const healthy = classifyFirmwareState({ ...normal, protocolOk });
    assert.equal(healthy.appVersion, normal.appVersion);
    assert.equal(healthy.firmwareRecovery, false);
    assert.equal(isFirmwareConfigReady(healthy), true);
  }
  assert.equal(isFirmwareConfigReady(null), false, 'no completed probe');
});

test('firmwareStateMessage prioritizes recovery guidance and stays silent for normal and pending states', () => {
  assert.equal(firmwareStateMessage({ firmwareRecovery: true, configResponsive: false, appVersion: '0.0.5.0' }), recoveryText);
  assert.equal(firmwareStateMessage({ firmwareRecovery: null, configResponsive: false, appVersion: '0.0.6.0' }), unresponsiveText);
  assert.match(firmwareStateMessage({ firmwareRecovery: null, configResponsive: false, appVersion: null }), /固件 未知/);
  assert.equal(firmwareStateMessage(null), '');
  assert.equal(firmwareStateMessage(classifyFirmwareState(normal)), '');
});

async function offlineServer(t) {
  const stubs = ['@sparklinkplayjoy/sdk-keyboard-v2', 'jszip'];
  const native = ['react', 'react-dom', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'lucide-react'];
  const server = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)), configFile: false, logLevel: 'error',
    server: { middlewareMode: true, hmr: false, ws: false, watch: null }, appType: 'custom',
    optimizeDeps: { noDiscovery: true }, css: { postcss: { plugins: [] } },
    // Native Node imports keep React shared with react-dom/server (including on Windows).
    environments: { ssr: { resolve: { builtins: [/^node:/, ...native], noExternal: stubs } } },
    plugins: [{
      name: 'offline-firmware-recovery-test', enforce: 'pre',
      resolveId(id) { return stubs.includes(id) ? `\0recovery:${id}` : null; },
      load(id) { return id.startsWith('\0recovery:') ? 'export default class Unused {}' : null; },
    }],
  });
  t.after(() => server.close());
  return server;
}

test('Banner renders both warnings but nothing while healthy or pending; App loads in SSR', async (t) => {
  const server = await offlineServer(t);
  const { default: Banner } = await server.ssrLoadModule('/src/components/FirmwareStateBanner.jsx');
  const render = (firmwareState) => renderToStaticMarkup(createElement(Banner, { firmwareState }));
  for (const [input, label] of [
    [{ ...normal, appVersion: '0.0.5.0' }, '恢复模式'],
    [{ ...normal, configResponsive: false }, '不应答配置命令'],
  ]) {
    const html = render(classifyFirmwareState(input));
    assert.ok(html.includes(label));
    assert.ok(html.includes(input.appVersion));
  }
  assert.equal(render(classifyFirmwareState(normal)), '');
  assert.equal(render(null), '');
  assert.equal(typeof (await server.ssrLoadModule('/src/App.jsx')).default, 'function');
  const appSource = await readFile(new URL('../src/App.jsx', import.meta.url), 'utf8');
  assert.match(appSource, /import FirmwareStateBanner from ['"]\.\/components\/FirmwareStateBanner(?:\.jsx)?['"]/);
  assert.match(appSource, /<FirmwareStateBanner\s+firmwareState=/);
});

test('read-only service probes in memory, publishes the classification and clears it on disconnect', async (t) => {
  assert.ok(NON_WRITE_METHOD_NAMES.includes('getFirmwareState'));
  assert.ok(!WRITE_METHOD_NAMES.includes('getFirmwareState'));
  const server = await offlineServer(t);
  const { keyboardService: service } = await server.ssrLoadModule('/src/services/keyboardService.js');
  t.mock.getter(globalThis, 'navigator', () => ({})); // No WebHID, even if the host supplies it.
  const log = t.mock.method(console, 'log', () => {});
  const serialNumber = 'OFFLINE-SERIAL-4321';
  for (const [name, failures, recovery] of [
    ['first response', 0, false], ['second response', 1, false],
    ['two timeouts', 2, null], ['known recovery image, two timeouts', 2, true],
    ['silent transport', 2, null],
  ]) {
    await t.test(name, { timeout: 6000 }, async (t) => {
      const appVersion = recovery === true ? '0.0.5.0' : '0.0.6.0';
      const device = { id: 'offline', vendorId: 7334, productId: recovery === true ? 27143 : 27141, serialNumber, opened: true };
      const inputReportManager = { MAX_RETRIES: 3 };
      const retryLimits = [];
      const silent = name === 'silent transport';
      const noReply = new Promise(() => {});
      const configProbe = t.mock.fn(async () => {
        retryLimits.push(inputReportManager.MAX_RETRIES);
        if (silent) return noReply;
        if (retryLimits.length <= failures) throw new Error('timeout');
        return { magnetic: true };
      });
      const protocolVersion = silent ? null : { mainVersion: 1, subVersion: 3 };
      const protocol = t.mock.fn(async () => silent ? noReply : protocolVersion);
      const matrix = t.mock.fn(async () => ({ keyLayoutStyle: [] }));
      const configRead = t.mock.fn(async () => ({ ok: true }));
      service.sdk = {
        deviceBase: { hidService: { inputReportManager, hidDevices: {} } },
        getDevices: async () => [device], init: async () => {},
        getDevicesInfo: async () => ({ appVersion, runModeVersion: 0, sn: serialNumber }),
        getDeviceFeature: configProbe, getProtocolVersion: protocol, getKeyLayoutStyle: matrix,
        getPerformance: configRead, getLightingArea: configRead, getLightingBase: configRead,
        sendCustomProtocol: configRead, getDefaultAxis: configRead, getRoute: configRead,
      };
      service.setReadOnly(true);
      assert.equal(service.getFirmwareState(), null);
      const published = [];
      const done = Promise.withResolvers();
      const unsubscribe = service.subscribe(({ firmwareState }) => {
        published.push(firmwareState);
        if (firmwareState && service.getDiagnostics()?.readback === 'done') done.resolve();
      });
      t.after(async () => { unsubscribe(); await service.closeDevice(); });
      const start = performance.now();
      assert.equal(await service.autoConnect(), true);
      if (silent) {
        assert.equal(service.getFirmwareState(), null);
        assert.equal(await service.readAllPerformance([{ id: 'A', row: 1, col: 2 }]), null);
        assert.equal(configRead.mock.callCount(), 0);
      }
      await done.promise;
      if (silent) assert.ok(performance.now() - start < 4000, 'three bounded waits, including timer scheduling slack');
      const state = service.getFirmwareState();
      assert.equal(published[0], null, 'pending before background readback');
      assert.deepEqual(published.at(-1), state);
      assert.equal(state.firmwareRecovery, recovery);
      assert.equal(state.configResponsive, failures < 2);
      assert.equal(state.appVersion, appVersion);
      assert.equal(configProbe.mock.callCount(), Math.min(2, failures + 1));
      assert.ok(retryLimits.every((n) => n === 1), 'no SDK-level retries inside either probe');
      assert.equal(inputReportManager.MAX_RETRIES, 3, 'restore SDK retry policy after success or timeout');
      assert.equal(protocol.mock.callCount(), 1);
      if (recovery !== false) {
        assert.equal(matrix.mock.callCount(), 0, 'no expensive matrix read during readback');
        const key = { id: 'A', row: 1, col: 2 };
        assert.equal(await service.getPerformance(key.row, key.col), null);
        assert.equal(await service.readAllPerformance([key]), null);
        assert.equal(await service.getLightingAreas(), null);
        assert.equal(await service.getLightingBase(), null);
        assert.equal(await service.getNexus61xLightingCapabilities(), null);
        assert.equal(await service.getDefaultAxis(), null);
        assert.equal(await service.getRoute(), null);
        assert.equal(configRead.mock.callCount(), 0);
      } else {
        assert.deepEqual(await service.getPerformance(1, 2), { ok: true });
      }
      const diagnostics = service.getDiagnostics();
      assert.equal(diagnostics.reason, state.reason);
      assert.equal(diagnostics.firmwareRecovery, recovery);
      assert.equal(diagnostics.configResponsive, failures < 2);
      assert.equal(diagnostics.appVersion, appVersion);
      assert.deepEqual(diagnostics.protocolVersion, protocolVersion);
      assert.ok(!JSON.stringify(published).includes(serialNumber));
      assert.ok(!JSON.stringify(log.mock.calls.map((call) => call.arguments)).includes(serialNumber));
      assert.deepEqual(diagnostics.blockedWrites, { total: 0, byMethod: {} });
      assert.equal(diagnostics.snMasked, '****4321');
      assert.ok(!JSON.stringify(diagnostics).includes(serialNumber));
      await service.closeDevice();
      assert.equal(service.getFirmwareState(), null);
      assert.equal(published.at(-1), null);
    });
  }
});
