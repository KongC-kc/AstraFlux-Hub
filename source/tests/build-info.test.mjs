import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 纯 Node 文本断言：buildInfo.js 是 ESM（export 语法），而 package.json 没有 "type" 字段，
// 所以在 Node 里不能直接 import 这个 .js 文件；这里只读源文本做核对。
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SOURCE_DIR = path.resolve(HERE, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(SOURCE_DIR, 'package.json'), 'utf8'));
const buildInfoSrc = fs.readFileSync(path.join(SOURCE_DIR, 'src/constants/buildInfo.js'), 'utf8');

test('package.json declares the nexus61x test flavor and a recognisable version', () => {
  assert.equal(pkg.buildFlavor, 'nexus61x-test');
  assert.match(pkg.version, /^1\.1\.3-nexus61x/, 'version 必须以 1.1.3-nexus61x 开头');
  assert.equal(pkg.main, 'electron/main.js');
});

test('package.json must not set "type" (electron/main.js, preload.js, logger.js are CommonJS)', () => {
  assert.equal(pkg.type, undefined);
});

test('buildInfo.js marks this as a fork test build', () => {
  assert.match(buildInfoSrc, /export const FORK_TEST_BUILD = true;/);
});

test('buildInfo.js stays in sync with package.json (flavor and version)', () => {
  assert.match(buildInfoSrc, new RegExp(`export const BUILD_FLAVOR = '${pkg.buildFlavor}';`));
  assert.match(buildInfoSrc, new RegExp(`export const BUILD_VERSION = '${pkg.version.replace(/\./g, '\\.')}';`));
  assert.match(buildInfoSrc, /export const BUILD_LABEL = 'NEXUS61X 测试版';/);
});

test('the fork test-build guard is wired into the updater and the Electron main process', () => {
  const updaterSrc = fs.readFileSync(path.join(SOURCE_DIR, 'src/services/updaterService.js'), 'utf8');
  assert.match(updaterSrc, /import \{ FORK_TEST_BUILD \} from '\.\.\/constants\/buildInfo\.js';/);
  assert.match(updaterSrc, /if \(FORK_TEST_BUILD\)/, 'checkBothVersions 必须在测试版下跳过软件本体更新检查');

  const mainSrc = fs.readFileSync(path.join(SOURCE_DIR, 'electron/main.js'), 'utf8');
  assert.match(mainSrc, /buildFlavor/, 'main.js 必须读取 package.json 的 buildFlavor');
  assert.match(mainSrc, /nexus61x-test/);
});
