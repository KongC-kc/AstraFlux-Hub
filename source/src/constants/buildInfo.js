/**
 * NEXUS61X 测试版 — 构建标识（fork 专属，单一事实来源）
 *
 * 这些值与同目录上一级的 package.json 一一对应，改版本号时两处必须一起改
 * （tests/build-info.test.mjs 会做文本断言）：
 *   - BUILD_VERSION   ↔ package.json "version"      （当前 "1.1.3-nexus61x.4"）
 *   - BUILD_FLAVOR    ↔ package.json "buildFlavor"  （当前 "nexus61x-test"）
 *   - FORK_TEST_BUILD ↔ buildFlavor === 'nexus61x-test' 时为 true
 *
 * 使用方：
 *   - src/services/updaterService.js：FORK_TEST_BUILD 为 true 时跳过「软件本体更新」检查，
 *     并禁止一切上游安装包的下载/安装入口（外设数据库更新不受影响）。
 *   - src/components/GlobalSettingsModal.jsx：自动更新开关默认值、测试版标识与版本号显示。
 *   - electron/main.js 不 import 本文件（CommonJS），而是直接读取 package.json 的 buildFlavor
 *     来做 userData / 单实例锁 / AppUserModelId 的隔离。
 */

export const FORK_TEST_BUILD = true;
export const BUILD_FLAVOR = 'nexus61x-test';
export const BUILD_LABEL = 'NEXUS61X 测试版';
export const BUILD_VERSION = '1.1.3-nexus61x.4';
