/**
 * NEXUS61X 官方 61 键视觉配列（纯数据 + 纯逻辑，供 Node 直接 import）
 *
 * 来源：Nexus 官方网页驱动公开静态前端 `nexusgame.cn/_nuxt/BSMMYoci.js`
 * （SHA-256 a3cc60bb0316421371048aad47764d1235af4599dcd2e0553b7bc6fcffbbc26a）：
 *   `On('nexus61x') = [...hn, bn.nexus61X]` —— 前四行为通用 ANSI 模板 `hn`，
 *   底行 `bn.nexus61X = [Ctrl, Win, Alt, Space, Alt, Menu, Ctrl, {...Fn, label: 'FN1'}]`。
 *   行键数 14 / 14 / 13 / 12 / 8 = 61。
 *
 * ⚠️ row / col 是官方前端在设备未提供矩阵时的回退值，不是真机物理矩阵：
 *   row = 视觉行号 + 1；col = fn[行][行内列下标] ?? 列下标（官方 `An()` 里的 `pn(i) / mn(i, a)`）。
 *   真机读回矩阵（getKeyLayoutStyle）成功时必须以设备矩阵为准，这里只作读不到矩阵时的兜底。
 *
 * 键 id：
 *   - 官方显式 id 原样保留：ControlLeft / AltLeft / AltRight / Menu / ControlRight / ShiftLeft / ShiftRight；
 *     FN1 的官方 id 是 `Fn`、label 是 `FN1`。
 *   - 其余键按官方 `id ?? label` 规则会得到 `Esc` / `1` / `Q` 这类无语义 id，这里沿用 Hub
 *     LAYOUT_60 的命名（Escape / Digit1 / KeyQ … / MetaLeft），以便改键、性能、灯光功能直接复用。
 *
 * 字段形状与 `keyboardLayouts.js` 的 `LAYOUT_60` 一致：{ id, label, sub?, width, x, y, row, col }。
 *   x：按单位宽度（u）从 0 逐键累加；y：视觉行号（0~4）；每行总宽 15u。
 */

import { normalizeNexusModel } from './nexus61x.mjs';

export const NEXUS61X_LAYOUT_KEY = 'nexus61x';
export const NEXUS61X_KEY_COUNT = 61;
export const NEXUS61X_ROW_KEY_COUNTS = Object.freeze([14, 14, 13, 12, 8]);
export const NEXUS61X_WIDTH_UNITS = 15;
export const NEXUS61X_HEIGHT_UNITS = 5;

/**
 * 官方前端回退列号表 `fn`（仅设备未提供矩阵时使用，不是真机矩阵）。
 * 行 2 的 Enter 与行 3 的右 Shift 落在 13 列（跳过 12），底行 Space 占 6 列位。
 */
export const NEXUS61X_FALLBACK_COLS = Object.freeze([
  Object.freeze([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]),
  Object.freeze([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]),
  Object.freeze([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 13]),
  Object.freeze([0, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 13]),
  Object.freeze([0, 1, 2, 6, 10, 11, 12, 13]),
]);

// 逐行键定义（视觉行序：从上到下、从左到右，与官方 `[...hn, bn.nexus61X]` 及硬件矩阵 row-major 顺序一致）
const NEXUS61X_KEY_SPECS = Object.freeze([
  // 行 0：Esc 1~0 - = Backspace(2u) → 14 键
  Object.freeze([
    { id: 'Escape', label: 'Esc', sub: '~', width: 1 },
    { id: 'Digit1', label: '1', sub: '!', width: 1 },
    { id: 'Digit2', label: '2', sub: '@', width: 1 },
    { id: 'Digit3', label: '3', sub: '#', width: 1 },
    { id: 'Digit4', label: '4', sub: '$', width: 1 },
    { id: 'Digit5', label: '5', sub: '%', width: 1 },
    { id: 'Digit6', label: '6', sub: '^', width: 1 },
    { id: 'Digit7', label: '7', sub: '&', width: 1 },
    { id: 'Digit8', label: '8', sub: '*', width: 1 },
    { id: 'Digit9', label: '9', sub: '(', width: 1 },
    { id: 'Digit0', label: '0', sub: ')', width: 1 },
    { id: 'Minus', label: '-', sub: '_', width: 1 },
    { id: 'Equal', label: '=', sub: '+', width: 1 },
    { id: 'Backspace', label: 'Backspace', sub: '⌫', width: 2 },
  ]),
  // 行 1：Tab(1.5u) Q~P [ ] \(1.5u) → 14 键
  Object.freeze([
    { id: 'Tab', label: 'Tab', sub: '⇥', width: 1.5 },
    { id: 'KeyQ', label: 'Q', width: 1 },
    { id: 'KeyW', label: 'W', width: 1 },
    { id: 'KeyE', label: 'E', width: 1 },
    { id: 'KeyR', label: 'R', width: 1 },
    { id: 'KeyT', label: 'T', width: 1 },
    { id: 'KeyY', label: 'Y', width: 1 },
    { id: 'KeyU', label: 'U', width: 1 },
    { id: 'KeyI', label: 'I', width: 1 },
    { id: 'KeyO', label: 'O', width: 1 },
    { id: 'KeyP', label: 'P', width: 1 },
    { id: 'BracketLeft', label: '[', sub: '{', width: 1 },
    { id: 'BracketRight', label: ']', sub: '}', width: 1 },
    { id: 'Backslash', label: '\\', sub: '|', width: 1.5 },
  ]),
  // 行 2：Caps(1.75u) A~L ; ' Enter(2.25u) → 13 键
  Object.freeze([
    { id: 'CapsLock', label: 'Caps', sub: '⇪', width: 1.75 },
    { id: 'KeyA', label: 'A', width: 1 },
    { id: 'KeyS', label: 'S', width: 1 },
    { id: 'KeyD', label: 'D', width: 1 },
    { id: 'KeyF', label: 'F', width: 1 },
    { id: 'KeyG', label: 'G', width: 1 },
    { id: 'KeyH', label: 'H', width: 1 },
    { id: 'KeyJ', label: 'J', width: 1 },
    { id: 'KeyK', label: 'K', width: 1 },
    { id: 'KeyL', label: 'L', width: 1 },
    { id: 'Semicolon', label: ';', sub: ':', width: 1 },
    { id: 'Quote', label: "'", sub: '"', width: 1 },
    { id: 'Enter', label: 'Enter', sub: '↵', width: 2.25 },
  ]),
  // 行 3：Shift_L(2.25u) Z~M , . / Shift_R(2.75u) → 12 键
  Object.freeze([
    { id: 'ShiftLeft', label: 'Shift', width: 2.25 },
    { id: 'KeyZ', label: 'Z', width: 1 },
    { id: 'KeyX', label: 'X', width: 1 },
    { id: 'KeyC', label: 'C', width: 1 },
    { id: 'KeyV', label: 'V', width: 1 },
    { id: 'KeyB', label: 'B', width: 1 },
    { id: 'KeyN', label: 'N', width: 1 },
    { id: 'KeyM', label: 'M', width: 1 },
    { id: 'Comma', label: ',', sub: '<', width: 1 },
    { id: 'Period', label: '.', sub: '>', width: 1 },
    { id: 'Slash', label: '/', sub: '?', width: 1 },
    { id: 'ShiftRight', label: 'Shift', width: 2.75 },
  ]),
  // 行 4（官方 61X 专属底行）：Ctrl(1.25u) Win(1.25u) Alt(1.25u) Space(6.25u) Alt(1.25u) Menu(1.25u) Ctrl(1.25u) FN1(1.25u) → 8 键
  // 官方显式 id：ControlLeft / AltLeft / Space / AltRight / Menu / ControlRight；Win 无显式 id → 沿用 Hub 的 MetaLeft；
  // 末键官方为 `{ id: 'Fn', label: 'FN1' }`。
  Object.freeze([
    { id: 'ControlLeft', label: 'Ctrl', width: 1.25 },
    { id: 'MetaLeft', label: 'Win', width: 1.25 },
    { id: 'AltLeft', label: 'Alt', width: 1.25 },
    { id: 'Space', label: 'Space', width: 6.25 },
    { id: 'AltRight', label: 'Alt', width: 1.25 },
    { id: 'Menu', label: 'Menu', width: 1.25 },
    { id: 'ControlRight', label: 'Ctrl', width: 1.25 },
    { id: 'Fn', label: 'FN1', width: 1.25 },
  ]),
]);

function buildRow(specs, rowIndex) {
  let x = 0;
  return specs.map((spec, colIndex) => {
    const key = {
      ...spec,
      x,
      y: rowIndex,
      // 官方前端回退值（非真机矩阵）：row = 视觉行号 + 1；col = fn[行][列下标] ?? 列下标
      row: rowIndex + 1,
      col: NEXUS61X_FALLBACK_COLS[rowIndex]?.[colIndex] ?? colIndex,
    };
    x += spec.width;
    return key;
  });
}

/** NEXUS61X 61 键视觉配列：5 行（14/14/13/12/8），形状同 LAYOUT_60。 */
export const LAYOUT_NEXUS61X = NEXUS61X_KEY_SPECS.map(buildRow);

/** 展开后的全部按键（row-major，与硬件矩阵按键顺序一致）。 */
export const NEXUS61X_KEYS = Object.freeze(LAYOUT_NEXUS61X.flat());

/** 官方接受的 61X 型号别名（NFKC → 小写 → 去空白及 `._-` 后）：`nexus61x` / `61x`。 */
export function isNexus61XModelAlias(value) {
  if (typeof value !== 'string' || !value) return false;
  const normalized = normalizeNexusModel(value);
  return normalized === 'nexus61x' || normalized === '61x';
}

/**
 * 判断一个 Hub 设备档案是否为 NEXUS61X（供配列解析等纯逻辑复用）。
 * 覆盖三类来源：
 *   ① 内置档案 / analyzeDeviceCapabilities 产物：layout 'nexus61x'、id 'nexus61x'、model 'Nexus61X'；
 *   ② 生态库派生的预选/手动档案：id 'nexus_61x'、model 'Nexus61X'（其 layout 会被覆写成 '61keys'）；
 *   ③ 任何 layout / layoutCategory / id / model / shortName / name 恰为官方型号别名的档案。
 * 只看档案自身声明的身份，不看 VID:PID：用户给 61X 硬件手动指定其它配列时仍应尊重其选择。
 */
export function isNexus61XProfile(profile) {
  if (!profile || typeof profile !== 'object') return false;
  return [
    profile.layout,
    profile.layoutCategory,
    profile.id,
    profile.model,
    profile.shortName,
    profile.name,
  ].some(isNexus61XModelAlias);
}
