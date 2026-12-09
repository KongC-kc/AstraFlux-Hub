#!/usr/bin/env node
/**
 * AstraFlux-HUB · NEXUS61X 测试版 —— 便携包打包脚本（仅用 Node 内置模块 + 已安装的 jszip）
 *
 * 用法：
 *   node tools/nexus61x/package-portable.cjs [--electron-dist <dir>] [--out <dir>] [--skip-build]
 *   node tools/nexus61x/package-portable.cjs --help
 *
 * 做什么：
 *   1. 先执行 `npm run build`（除非 --skip-build，此时要求 dist/index.html 比 src/ 等输入源都新）；
 *   2. 组装 <out>/AstraFlux-HUB-NEXUS61X-<version>-win-x64/ ：
 *        - Electron 发行目录的全部运行时文件（electron.exe 改名为 AstraFlux-HUB-NEXUS61X.exe，
 *          不带 resources/default_app.asar*）；
 *        - resources/app/ = package.json + electron/（排除 generate-icon.js）+ dist/；
 *        - 不复制 node_modules/、src/、tests/、tools/。
 *   3. 用 jszip（DEFLATE）打成同名 .zip；
 *   4. 写 SHA256SUMS.txt（zip 的 SHA-256，兼容 sha256sum -c）与 BUILD-INFO.txt。
 *
 * 路径约定（脚本内不硬编码用户名，全部由 __dirname 推导并用 path.resolve 处理）：
 *   SOURCE_DIR      = <repo>/source               （本文件上两级）
 *   REPO_ROOT       = <repo>                      （source 的上一级）
 *   WORKSPACE_ROOT  = <workspace>                 （source 的上两级；仅当布局为 <workspace>/AstraFlux-Hub/source 时成立）
 *   默认 Electron 发行目录 = <workspace>/.tools/electron-runtime/node_modules/electron/dist
 *   默认输出目录          = <workspace>/dist-nexus61x/
 *   若布局不符（例如仓库被 clone 到别处），必须显式传 --electron-dist 与 --out。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

// ---------------------------------------------------------------------------
// 路径推导
// ---------------------------------------------------------------------------
const SCRIPT_DIR = __dirname; // <repo>/source/tools/nexus61x
const SOURCE_DIR = path.resolve(SCRIPT_DIR, '..', '..');
const REPO_ROOT = path.resolve(SOURCE_DIR, '..');
const DERIVED_WORKSPACE_ROOT = path.resolve(SOURCE_DIR, '..', '..');

const EXPECTED_REPO_DIR_NAME = 'AstraFlux-Hub';
const EXE_NAME = 'AstraFlux-HUB-NEXUS61X.exe';
const PKG_NAME = 'AstraFlux-HUB-NEXUS61X';
const PLATFORM_TAG = 'win-x64';
const BUILD_FLAVOR = 'nexus61x-test';

// 从 electron 发行目录里排除的条目（相对于发行目录，路径分隔符统一为 '/'）
const ELECTRON_DIST_EXCLUDE = [
  'electron.exe', // 单独复制并改名
  'resources/default_app.asar',
  'resources/default_app.asar.unpacked',
];

// 复制到 resources/app/electron/ 时排除的文件
const ELECTRON_SRC_EXCLUDE_FILES = new Set(['generate-icon.js']);

// ---------------------------------------------------------------------------
// 工具函数
// ---------------------------------------------------------------------------
const log = (msg = '') => console.log(msg);
const toPosix = (p) => p.split(path.sep).join('/');
const fmtBytes = (n) => `${n.toLocaleString('en-US')} B (${(n / 1024 / 1024).toFixed(2)} MiB)`;
const die = (msg, code = 1) => {
  console.error(`\n[package-portable] 错误: ${msg}\n`);
  process.exit(code);
};

function parseArgs(argv) {
  const opts = { electronDist: null, out: null, skipBuild: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) die(`参数 ${a} 需要一个值`);
      return v;
    };
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--electron-dist') opts.electronDist = path.resolve(next());
    else if (a === '--out') opts.out = path.resolve(next());
    else if (a === '--skip-build') opts.skipBuild = true;
    else die(`未知参数: ${a}（用 --help 查看用法）`);
  }
  return opts;
}

function printHelp() {
  log(
    [
      '用法: node tools/nexus61x/package-portable.cjs [选项]',
      '',
      '  --electron-dist <dir>  Electron 发行目录（含 electron.exe 与 version），',
      `                        默认 <工作区根>/.tools/electron-runtime/node_modules/electron/dist`,
      `  --out <dir>            输出目录，默认 <工作区根>/dist-nexus61x/`,
      '  --skip-build           不执行 npm run build；要求 dist/index.html 比 src/ 等输入源都新，否则报错',
      '  --help, -h             显示本帮助',
      '',
      `SOURCE_DIR     = ${SOURCE_DIR}`,
      `REPO_ROOT      = ${REPO_ROOT}`,
      `WORKSPACE_ROOT = ${DERIVED_WORKSPACE_ROOT}（仅当布局为 <workspace>/${EXPECTED_REPO_DIR_NAME}/source 时才作为默认根）`,
    ].join('\n')
  );
}

/** 布局判定：<workspace>/AstraFlux-Hub/source 才认“source 的上两级是工作区根” */
function isExpectedLayout() {
  return (
    path.basename(REPO_ROOT) === EXPECTED_REPO_DIR_NAME &&
    path.basename(SOURCE_DIR) === 'source' &&
    DERIVED_WORKSPACE_ROOT !== REPO_ROOT &&
    DERIVED_WORKSPACE_ROOT !== path.parse(DERIVED_WORKSPACE_ROOT).root &&
    fs.existsSync(DERIVED_WORKSPACE_ROOT)
  );
}

/** 递归列出文件（返回绝对路径数组） */
function listFilesRecursive(dir) {
  const out = [];
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.isFile()) out.push(p);
    }
  };
  walk(dir);
  return out;
}

/** 只允许删除 outDir 直接之下、名字完全匹配的条目，避免误删 */
function safeRemoveChild(parentDir, childName) {
  const target = path.resolve(parentDir, childName);
  if (path.dirname(target) !== path.resolve(parentDir) || path.basename(target) !== childName) {
    die(`拒绝删除非预期路径: ${target}`);
  }
  fs.rmSync(target, { recursive: true, force: true });
}

function sha256OfFile(filePath) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(filePath);
    s.on('data', (c) => h.update(c));
    s.on('end', () => resolve(h.digest('hex')));
    s.on('error', reject);
  });
}

function gitInfo() {
  const run = (args) => {
    const r = spawnSync('git', args, { cwd: SOURCE_DIR, encoding: 'utf8', windowsHide: true });
    return r.status === 0 ? String(r.stdout).trim() : null;
  };
  const commit = run(['rev-parse', '--short', 'HEAD']);
  if (commit === null) return { available: false };
  const branch = run(['rev-parse', '--abbrev-ref', 'HEAD']) || '(unknown)';
  const status = run(['status', '--porcelain']) || '';
  const changed = status ? status.split(/\r?\n/).filter(Boolean) : [];
  return { available: true, branch, commit, changed };
}

// ---------------------------------------------------------------------------
// 1. 构建判定
// ---------------------------------------------------------------------------
function newestInputMtime() {
  // 只看 Vite 构建真正消费的输入（electron/ 是原样复制的，不影响 dist/ 新旧）
  const inputs = ['src', 'public', 'index.html', 'vite.config.js', 'postcss.config.js', 'tailwind.config.js', 'package.json'];
  let newest = 0;
  let newestPath = null;
  for (const rel of inputs) {
    const p = path.join(SOURCE_DIR, rel);
    if (!fs.existsSync(p)) continue;
    const files = fs.statSync(p).isDirectory() ? listFilesRecursive(p) : [p];
    for (const f of files) {
      const m = fs.statSync(f).mtimeMs;
      if (m > newest) {
        newest = m;
        newestPath = path.relative(SOURCE_DIR, f);
      }
    }
  }
  return { newest, newestPath };
}

/**
 * 定位 npm-cli.js，优先级：
 *   1. 通过 `npm run` 调用本脚本时，npm_execpath 即 npm-cli.js；
 *   2. 官方 Node 发行版：<node.exe 所在目录>/node_modules/npm/bin/npm-cli.js；
 *   3. 都找不到返回 null（调用方回退到 shell 方式调用 PATH 上的 npm）。
 * 用 node 直接跑 npm-cli.js 可避免 shell:true 拼接参数（Node 24 已标记 DEP0190）。
 */
function resolveNpmCli() {
  const fromEnv = process.env.npm_execpath;
  if (fromEnv && /npm-cli\.js$/i.test(fromEnv) && fs.existsSync(fromEnv)) return fromEnv;
  const guess = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (fs.existsSync(guess)) return guess;
  return null;
}

/** 用当前 node 执行 `npm <args...>`，输出直接透传；返回退出码（启动失败返回 -1） */
function runNpm(args) {
  const npmCli = resolveNpmCli();
  const r = npmCli
    ? spawnSync(process.execPath, [npmCli, ...args], { cwd: SOURCE_DIR, stdio: 'inherit' })
    : spawnSync('npm', args, { cwd: SOURCE_DIR, stdio: 'inherit', shell: process.platform === 'win32' });
  return r.error ? -1 : r.status;
}

function ensureBuild(skipBuild) {
  const distIndex = path.join(SOURCE_DIR, 'dist', 'index.html');
  if (!skipBuild) {
    log('[1/4] 执行 npm run build ...');
    const code = runNpm(['run', 'build']);
    if (code !== 0) die(`npm run build 失败 (exit ${code})`, code || 1);
    if (!fs.existsSync(distIndex)) die('npm run build 成功但未找到 dist/index.html');
    return;
  }

  // --skip-build：要求已有 dist 且比输入源新
  if (!fs.existsSync(distIndex)) {
    die('未找到 dist/index.html。请先执行 `npm run build`，或去掉 --skip-build 让本脚本自动构建。');
  }
  const distMtime = fs.statSync(distIndex).mtimeMs;
  const { newest, newestPath } = newestInputMtime();
  if (newest > distMtime) {
    die(
      `dist/ 已过期：${newestPath}（${new Date(newest).toISOString()}）比 dist/index.html（${new Date(distMtime).toISOString()}）新。\n` +
        '请先执行 `npm run build`，或去掉 --skip-build 让本脚本自动构建。'
    );
  }
  log('[1/4] --skip-build：dist/index.html 比输入源新，复用现有构建。');
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const layoutOk = isExpectedLayout();
  const electronDist = opts.electronDist || (layoutOk ? path.resolve(DERIVED_WORKSPACE_ROOT, '.tools', 'electron-runtime', 'node_modules', 'electron', 'dist') : null);
  const outDir = opts.out || (layoutOk ? path.resolve(DERIVED_WORKSPACE_ROOT, 'dist-nexus61x') : null);

  if (!outDir) {
    die(`无法由 __dirname 推导工作区根（当前 source 的上两级是 ${DERIVED_WORKSPACE_ROOT}，不符合 <workspace>/${EXPECTED_REPO_DIR_NAME}/source 布局）。请显式传 --out <dir>（以及 --electron-dist <dir>）。`);
  }
  if (!electronDist) {
    die(`无法由 __dirname 推导工作区根以定位 Electron 运行时。请显式传 --electron-dist <dir>（指向含 electron.exe 的目录）。`);
  }
  if (!fs.existsSync(path.join(electronDist, 'electron.exe'))) {
    die(
      `Electron 发行目录不合法（缺 electron.exe）: ${electronDist}\n` +
        '请先在工作区 .tools/electron-runtime/ 下安装 Electron 运行时（npm init -y && npm i electron@<版本>）；\n' +
        '若安装后仍没有 dist/electron.exe（postinstall 未执行），手动执行 node node_modules/electron/install.js；\n' +
        '或用 --electron-dist 指向一个已包含 electron.exe 的目录。'
    );
  }
  const versionFile = path.join(electronDist, 'version');
  const electronVersion = fs.existsSync(versionFile) ? fs.readFileSync(versionFile, 'utf8').trim() : 'unknown';

  const pkg = JSON.parse(fs.readFileSync(path.join(SOURCE_DIR, 'package.json'), 'utf8'));
  if (pkg.buildFlavor !== BUILD_FLAVOR) {
    die(`package.json 的 buildFlavor 应为 "${BUILD_FLAVOR}"，当前为 "${pkg.buildFlavor}"。本脚本只打包 NEXUS61X 测试版。`);
  }
  const appVersion = String(pkg.version);
  const mainRel = pkg.main || 'electron/main.js';
  if (!fs.existsSync(path.join(SOURCE_DIR, mainRel))) die(`package.json 的 main (${mainRel}) 不存在`);

  log('NEXUS61X 测试版便携包打包');
  log(`  应用版本 : ${appVersion} (${BUILD_FLAVOR})`);
  log(`  Electron : ${electronVersion}  <- ${electronDist}`);
  log(`  输出目录 : ${outDir}`);

  // 1. 构建
  ensureBuild(opts.skipBuild);

  // 2. 组装
  const folderName = `${PKG_NAME}-${appVersion}-${PLATFORM_TAG}`;
  const stageDir = path.resolve(outDir, folderName);
  const appDir = path.join(stageDir, 'resources', 'app');
  log(`[2/4] 组装 ${folderName}/ ...`);
  fs.mkdirSync(outDir, { recursive: true });
  safeRemoveChild(outDir, folderName);
  fs.mkdirSync(appDir, { recursive: true });

  // 2a. Electron 运行时（全部文件，排除 electron.exe 与 default_app）
  const excludeSet = new Set(ELECTRON_DIST_EXCLUDE.map(toPosix));
  fs.cpSync(electronDist, stageDir, {
    recursive: true,
    filter: (src) => {
      const rel = toPosix(path.relative(electronDist, src));
      if (rel === '') return true;
      return !excludeSet.has(rel) && !excludeSet.has(rel + '/');
    },
  });
  fs.copyFileSync(path.join(electronDist, 'electron.exe'), path.join(stageDir, EXE_NAME));

  // 2b. 应用：package.json + electron/（排除 generate-icon.js）+ dist/
  fs.copyFileSync(path.join(SOURCE_DIR, 'package.json'), path.join(appDir, 'package.json'));
  fs.cpSync(path.join(SOURCE_DIR, 'electron'), path.join(appDir, 'electron'), {
    recursive: true,
    filter: (src) => !ELECTRON_SRC_EXCLUDE_FILES.has(path.basename(src)),
  });
  fs.cpSync(path.join(SOURCE_DIR, 'dist'), path.join(appDir, 'dist'), { recursive: true });

  // 2c. 结构自检
  const stagedPkg = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8'));
  if (!fs.existsSync(path.join(appDir, stagedPkg.main))) die(`自检失败: resources/app/${stagedPkg.main} 不存在`);
  if (!fs.existsSync(path.join(appDir, 'dist', 'index.html'))) die('自检失败: resources/app/dist/index.html 不存在');
  if (fs.existsSync(path.join(stageDir, 'resources', 'default_app.asar'))) die('自检失败: 不应包含 resources/default_app.asar');
  for (const forbidden of ['node_modules', 'src', 'tests', 'tools']) {
    if (fs.existsSync(path.join(appDir, forbidden))) die(`自检失败: resources/app 不应包含 ${forbidden}/`);
  }
  if (fs.existsSync(path.join(stageDir, 'electron.exe'))) die('自检失败: electron.exe 应已改名');
  const runtimeFiles = listFilesRecursive(stageDir);
  const totalBytes = runtimeFiles.reduce((n, f) => n + fs.statSync(f).size, 0);
  log(`  共 ${runtimeFiles.length} 个文件，${fmtBytes(totalBytes)}`);

  // 3. 打 zip（DEFLATE）
  const zipName = `${folderName}.zip`;
  const zipPath = path.resolve(outDir, zipName);
  log(`[3/4] 压缩 ${zipName} (DEFLATE) ...`);
  let JSZip;
  try {
    JSZip = require('jszip');
  } catch (e) {
    die('缺少 jszip 依赖。请在 source/ 下执行 `npm ci --ignore-scripts` 后重试。');
  }
  safeRemoveChild(outDir, zipName);
  const zip = new JSZip();
  const stageRoot = `${folderName}/`;
  for (const abs of runtimeFiles) {
    const rel = toPosix(path.relative(stageDir, abs));
    const st = fs.statSync(abs);
    zip.file(stageRoot + rel, fs.readFileSync(abs), { date: new Date(st.mtimeMs) });
  }
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(zipPath);
    out.on('error', reject);
    out.on('close', resolve);
    zip.generateNodeStream({
      compression: 'DEFLATE',
      compressionOptions: { level: 6 },
      platform: 'DOS',
    }).on('error', reject).pipe(out);
  });
  const zipBytes = fs.statSync(zipPath).size;
  const sha256 = await sha256OfFile(zipPath);
  log(`  ${zipName}  ${fmtBytes(zipBytes)}`);
  log(`  SHA-256  ${sha256}`);

  // 4. 校验和 + 构建信息
  log('[4/4] 写入 SHA256SUMS.txt / BUILD-INFO.txt ...');
  fs.writeFileSync(path.join(outDir, 'SHA256SUMS.txt'), `${sha256}  ${zipName}\n`, 'utf8');

  const builtAt = new Date();
  const git = gitInfo();
  const nodeVersion = process.versions.node;
  const npmVersion = (() => {
    const npmCli = resolveNpmCli();
    const r = npmCli
      ? spawnSync(process.execPath, [npmCli, '--version'], { encoding: 'utf8', windowsHide: true })
      : spawnSync('npm', ['--version'], { encoding: 'utf8', shell: process.platform === 'win32', windowsHide: true });
    return r.status === 0 ? String(r.stdout).trim() : 'unknown';
  })();
  const infoLines = [
    'AstraFlux-HUB · NEXUS61X 测试版 —— 构建信息',
    '',
    `应用名称        : ${PKG_NAME}`,
    `应用版本        : ${appVersion}`,
    `buildFlavor     : ${pkg.buildFlavor}`,
    `平台            : ${PLATFORM_TAG} (${process.platform} ${process.arch})`,
    `构建时间        : ${builtAt.toISOString()}  (${builtAt.toString()})`,
    '',
    'Git',
    git.available
      ? `  分支            : ${git.branch}`
      : '  （不可用：不在 git 仓库中或 git 不在 PATH）',
    ...(git.available
      ? [
          `  提交            : ${git.commit}`,
          `  含未提交改动    : ${git.changed.length ? `是（${git.changed.length} 项）` : '否'}`,
          ...git.changed.slice(0, 50).map((l) => `      ${l}`),
          ...(git.changed.length > 50 ? [`      ...（其余 ${git.changed.length - 50} 项省略）`] : []),
        ]
      : []),
    '',
    '工具链',
    `  Electron        : ${electronVersion}`,
    `  Electron 目录   : ${electronDist}`,
    `  Node            : ${nodeVersion}`,
    `  npm             : ${npmVersion}`,
    `  打包脚本        : ${toPosix(path.relative(REPO_ROOT, __filename))}`,
    `  源码目录        : ${SOURCE_DIR}`,
    '',
    '产物',
    `  目录            : ${folderName}/  （${runtimeFiles.length} 个文件，${totalBytes} B）`,
    `  压缩包          : ${zipName}  （${zipBytes} B）`,
    `  SHA-256         : ${sha256}`,
    '',
    '说明',
    '  - 测试版默认开启只读模式（首次接触先核对识别结果）：所有会写设备的操作在服务层被直接拦截；确认设备识别无误后在「其他设置 → 只读模式」关闭。',
    '  - 测试版默认关闭自动更新，且不检查/不下载/不安装上游软件更新；外设数据库更新不受影响。',
    '  - 设置与日志落在独立的 %APPDATA%\\AstraFlux-HUB-NEXUS61X 目录，不与已安装的官方版共享，也不与其单实例锁冲突。',
    '  - 可用 --user-data-dir=<目录> 指定独立的用户数据目录。',
  ];
  fs.writeFileSync(path.join(outDir, 'BUILD-INFO.txt'), `\uFEFF${infoLines.join('\n')}\n`, 'utf8');

  log('');
  log('完成。产物：');
  log(`  ${stageDir}`);
  log(`  ${zipPath}`);
  log(`  ${path.join(outDir, 'SHA256SUMS.txt')}`);
  log(`  ${path.join(outDir, 'BUILD-INFO.txt')}`);
}

main().catch((e) => die(e && e.stack ? e.stack : String(e)));
