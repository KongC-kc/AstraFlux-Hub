import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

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
    resolve: { preserveSymlinks: true },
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
  await t.test('disconnected and read-only panels show the write gates', async () => {
    const { default: Panel } = await server.ssrLoadModule(panel);
    const markup = renderToStaticMarkup(createElement(Panel, { deviceProfile: { id: 'nexus61x' }, readOnly: true }));
    assert.ok(markup.includes('未连接设备，写入已禁用'));
    assert.ok(markup.includes('只读模式，写入已禁用'));
    assert.equal(renderToStaticMarkup(createElement(Panel, { deviceProfile: { id: 'other' } })), '');
  });
  await t.test('readback renders the device values and all six saved and display packets independently', async () => {
    const { LightingReadback } = await server.ssrLoadModule(panel);
    const packets = (makeColor) => Array.from({ length: 6 }, (_, i) => Array.from({ length: 14 }, (_, j) => makeColor(i, j)));
    const state = {
      base: { open: 2, mode: 20, luminance: 73, speed: 18, direction: 1, selectStaticColor: 6 },
      palette: Array.from({ length: 8 }, (_, R) => ({ R, G: 0, B: 255 })), correction: { R: 9, G: 18, B: 27 },
      saved: packets((i, j) => ({ R: 15, G: i, B: j, isCustom: j % 2 === 1 })),
      display: packets((i, j) => ({ R: 240, G: i, B: j, flag: 128 + j })),
    };
    const markup = renderToStaticMarkup(createElement(LightingReadback, { state }));
    for (const value of ['OpenUp', '模式 20', '亮度 73', '速度 18', 'Backward', '静态色 6', '#0700ff', 'R 9 · G 18 · B 27',
      '已保存包（6 包）', '#0f050c #0f050d*', '显示包（6 包）', '#f0050c/140 #f0050d/141']) assert.ok(markup.includes(value), value);
  });
});

test('61X panel routes state, verified settings, switch and combined solid color actions through keyboardService', async () => {
  const text = await source(panel);
  for (const method of [
    'getNexus61xLightingCapabilities', 'getLowerLightingState', 'getNexus61xDualColorState',
    'setNexus61xDualColorEnabled', 'applyNexus61xDualColorSolid', 'subscribe',
    'getNexus61xBottomSync', 'setNexus61xBottomSyncEnabled',
    'getLowerLightingBase', 'getLowerLightingPalette', 'getLowerLightingCorrection',
    'setLowerLightingBase', 'setLowerLightingPalette', 'setLowerLightingCorrection',
  ]) assert.ok(text.includes(`keyboardService.${method}(`), method);
  assert.match(text, /applyNexus61xDualColorSolid\(\{ upperColor: upper, lowerColor: lower, enableDualColor: true \}\)/);
  assert.match(text, /onClick=\{applySolid\}>应用上下灯位颜色/);
  assert.match(text, /setNexus61xDualColorEnabled\(enabled\)[\s\S]*?await refreshStatus\(isCurrent\)/);
  // 底灯同步主键盘：真机验证开启时底灯带镜像主键盘灯色，关闭时显示自身灯效；开关同样写后回读
  assert.match(text, /role="switch" checked=\{probe\?\.bottomSync === true\}\s+disabled=\{!canWrite \|\| typeof probe\?\.bottomSync !== 'boolean'\} onChange=\{toggleBottomSync\} \/>底灯同步主键盘/);
  assert.match(text, /setNexus61xBottomSyncEnabled\(enabled\)[\s\S]*?await refreshStatus\(isCurrent\)/);
  for (const gate of ['keyboardService.readOnly', 'state.readOnly', 'caps?.version === 2', 'disabled={!canWrite', 'live.current === session']) {
    assert.ok(text.includes(gate), gate);
  }
  assert.doesNotMatch(text, /keyboardService\.(setNexus61xLowerCustomLightingDirectDrive|setNexus61xUpperCustomLighting)\(/);
});

test('LightingTab mounts the panel only for nexus61x and receives the gates from App', async () => {
  const [tabText, appText] = await Promise.all([source(lighting), source(app)]);
  assert.match(tabText, /import Nexus61xLightingPanel from ['"]\.\/Nexus61xLightingPanel['"]/);
  assert.match(tabText, /deviceProfile\?\.id === 'nexus61x' && \(\s*<Nexus61xLightingPanel\s+deviceProfile=\{deviceProfile\}\s+readOnly=\{readOnly\}/);
  assert.match(appText, /<LightingTab\s+deviceProfile=\{deviceProfile\}\s+readOnly=\{readOnly\}/);
});
