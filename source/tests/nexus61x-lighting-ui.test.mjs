import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const panel = '/src/components/Nexus61xLightingPanel.jsx';
const lighting = '/src/components/LightingTab.jsx';
const app = '/src/App.jsx';
const source = (path) => readFile(new URL(`..${path}`, import.meta.url), 'utf8');

test('61X lighting panel, LightingTab and App evaluate with Vite SSR', async (t) => {
  const stubs = ['@sparklinkplayjoy/sdk-keyboard-v2', 'jszip'];
  const server = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false,
    logLevel: 'error',
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    appType: 'custom',
    optimizeDeps: { noDiscovery: true },
    css: { postcss: { plugins: [] } },
    ssr: { noExternal: stubs },
    plugins: [{
      name: 'lighting-ui-test-stubs',
      enforce: 'pre',
      resolveId(id) { return stubs.includes(id) ? `\0lighting-stub:${id}` : null; },
      load(id) { return id.startsWith('\0lighting-stub:') ? 'export default class Stub {}' : null; },
    }],
  });
  t.after(() => server.close());
  for (const path of [panel, lighting, app]) {
    assert.equal(typeof (await server.ssrLoadModule(path)).default, 'function', path);
  }
});

test('61X panel wires guarded write actions and channel-specific reads through keyboardService', async () => {
  const text = await source(panel);
  for (const method of [
    'getNexus61xLightingCapabilities', 'getLowerLightingBase', 'getLowerLightingPalette',
    'getLowerLightingCorrection', 'getLightingCustom', 'getLowerLightingSaved', 'setLowerLightingBase',
    'setLowerLightingPalette', 'setLowerLightingCorrection', 'setNexus61xUpperCustomLighting',
    'setNexus61xLowerCustomLightingDirectDrive', 'subscribe',
  ]) assert.ok(text.includes(`keyboardService.${method}(`), method);
  for (const gate of ['keyboardService.readOnly', 'state.readOnly', 'dualColorEnabled === true', 'disabled={!canWrite']) {
    assert.ok(text.includes(gate), gate);
  }
});

test('LightingTab mounts the panel only for nexus61x and receives the gates from App', async () => {
  const [tabText, appText] = await Promise.all([source(lighting), source(app)]);
  assert.match(tabText, /import Nexus61xLightingPanel from ['"]\.\/Nexus61xLightingPanel['"]/);
  assert.match(tabText, /deviceProfile\?\.id === 'nexus61x' && \(\s*<Nexus61xLightingPanel\s+deviceProfile=\{deviceProfile\}\s+readOnly=\{readOnly\}/);
  assert.match(appText, /<LightingTab\s+deviceProfile=\{deviceProfile\}\s+readOnly=\{readOnly\}/);
});
