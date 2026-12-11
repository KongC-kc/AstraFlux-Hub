/**
 * NEXUS61X 双灯 / 上下灯位独立调色 —— 纯逻辑编解码（WP-F1 前期实现）
 *
 * 协议来自 Nexus 官方公开网页前端静态资源（见 nexus61x-research/EVIDENCE-lighting.md，
 * bundle `BSMMYoci.js` SHA-256 `a3cc60bb0316421371048aad47764d1235af4599dcd2e0553b7bc6fcffbbc26a`）。
 * 本模块只做纯函数编解码：无 I/O、无 React、无 SDK 导入；传输由 keyboardService 注入
 * （`this.sdk.sendCustomProtocol`），写方法在 service 层经只读门控拦截。
 *
 * ── 重要安全边界 ──
 * `$r` 能力回读的 `dualColorEnabled` 是开关当前值。下灯网格 6×14 = 84 灯位，
 * 与 61 键物理矩阵的映射关系（`customMatrix` / `lightingPositions`）属真机验证项。
 *
 * 下灯命令帧（64 字节）：
 *   [0x0A, 0x01, rw, 0x06, 0x01, sub, packet] + payload（自第 7 字节起，≤ 56 字节）
 *   rw ∈ {1=读, 2=写}；sub ∈ 0..5（0=base, 1=palette, 2=correction, 3=saved, 4=display, 5=capabilities）
 *   packet：仅 sub∈{3,4} 可为 0..5，否则必须 0；sub∈{4,5} 只读。
 * 应答校验：长度 64、前 7 字节回显、byte[63] 状态码为 0；写入且有 payload 时回显 payload。
 * Aura 命令使用 [0x0A, 0x01, rw, id] 四字节帧头，其应答独立解析。
 */

// ─────────────────────────────────────────────────────────────────────────────
// 常量
// ─────────────────────────────────────────────────────────────────────────────

/** 私有下灯命令的首字节（`sendCustomProtocol` 载荷的 command byte）。 */
export const NEXUS61X_LOWER_LAMP_CMD = 0x0a;

/** 下灯及 Aura 命令的读写方向，不是上下灯区域编号。 */
export const LAMP_RW_READ = 1;
export const LAMP_RW_WRITE = 2;
/** @deprecated 误导性旧名。请改用 LAMP_RW_READ。 */
export const LAMP_UPPER = LAMP_RW_READ;
/** @deprecated 误导性旧名。请改用 LAMP_RW_WRITE。 */
export const LAMP_LOWER = LAMP_RW_WRITE;

/** 子功能（sub）取值。 */
export const SUBF_BASE = 0;
export const SUBF_PALETTE = 1;
export const SUBF_CORRECTION = 2;
export const SUBF_SAVED = 3;
export const SUBF_DISPLAY = 4;
export const SUBF_CAPABILITIES = 5;

/** byte[63] 状态码的中文标签，下标即状态码（0=成功）。 */
export const REPLY_STATUS = Object.freeze([
  '成功',
  '操作不支持',
  '区域非法',
  '子功能非法',
  '包号非法',
  '参数值非法',
]);

/** base 编码里 open 的取值 → 字符串（`Jr` 数组）。 */
export const OPEN_INDEX = Object.freeze(['Close', 'OpenDown', 'OpenUp', 'Open']);

/** base 编码里 direction 的取值 → 字符串。 */
export const DIRECTION_INDEX = Object.freeze(['Forward', 'Backward']);

/** 下灯网格固定规格（`$r` 能力回读要求一致，属真机验证项）。 */
export const NEXUS61X_LOWER_GRID = Object.freeze({
  rows: 6,
  cols: 14,
  slots: 84,
  colorsPerPacket: 14,
  packets: 6,
});

/** 请求/应答帧长、有效载荷长度与字节范围。 */
export const NEXUS61X_LIGHTING_FRAME_LENGTH = 64;
export const NEXUS61X_LIGHTING_PAYLOAD_LENGTH = 56;
export const NEXUS61X_LIGHTING_HEADER_LENGTH = 7;

// ─────────────────────────────────────────────────────────────────────────────
// 错误类与错误码
// ─────────────────────────────────────────────────────────────────────────────

export const NEXUS61X_LIGHTING_ERROR_CODES = Object.freeze({
  NO_DEVICE: 'NO_DEVICE',
  TRANSPORT: 'TRANSPORT',
  NO_REPLY: 'NO_REPLY',
  INVALID_REPLY_LENGTH: 'INVALID_REPLY_LENGTH',
  REPLY_MISMATCH: 'REPLY_MISMATCH',
  STATUS_ERROR: 'STATUS_ERROR',
  INVALID_RW: 'INVALID_RW',
  INVALID_AURA_ID: 'INVALID_AURA_ID',
  INVALID_SUB: 'INVALID_SUB',
  INVALID_PACKET: 'INVALID_PACKET',
  UNSUPPORTED_SUB: 'UNSUPPORTED_SUB',
  INVALID_PAYLOAD: 'INVALID_PAYLOAD',
  FIRMWARE_V12_UNSUPPORTED: 'FIRMWARE_V12_UNSUPPORTED',
  INVALID_BASE: 'INVALID_BASE',
  INVALID_PALETTE: 'INVALID_PALETTE',
  INVALID_CORRECTION: 'INVALID_CORRECTION',
  INVALID_CUSTOM_PACKET: 'INVALID_CUSTOM_PACKET',
  INVALID_DISPLAY_PACKET: 'INVALID_DISPLAY_PACKET',
});

/**
 * 统一的 NEXUS61X 下灯错误：`code`（错误码）、`step`（操作名，可选）、`details`（诊断详情）。
 * 与 `nexus61xSocdV2.mjs` 的 `Nexus61xSocdV2Error` 同构，便于 UI 层按 `err.code` 分支。
 */
export class Nexus61xLightingError extends Error {
  constructor(message, { code = 'TRANSPORT', step = null, cause, details = null } = {}) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'Nexus61xLightingError';
    this.code = code;
    this.step = step;
    this.details = details;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 字节规范化与校验助手
// ─────────────────────────────────────────────────────────────────────────────

/** 把 Uint8Array / DataView / ArrayBuffer / 数组 / 可迭代对象归一化为 Uint8Array；非法返回 null。 */
function asUint8Array(raw) {
  if (raw instanceof Uint8Array) return raw;
  if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (Array.isArray(raw)) return Uint8Array.from(raw);
  if (raw && typeof raw[Symbol.iterator] === 'function' && typeof raw !== 'string') {
    return Uint8Array.from(raw);
  }
  return null;
}

/** 设备应答归一化；空应答（超时/无 input report）抛 NO_REPLY。 */
export function normalizeNexus61xLightingReply(raw) {
  const bytes = asUint8Array(raw);
  if (!bytes || bytes.byteLength === 0) {
    throw new Nexus61xLightingError(
      'NEXUS61X 下灯设备应答为空（超时或无 input report）',
      { code: 'NO_REPLY', details: { received: raw === null ? 'null' : typeof raw } },
    );
  }
  return bytes;
}

/** 要求字节序列长度恰为 `length`；不满足抛带 `code` 的错误。 */
function requireBytes(raw, length, label, code) {
  const bytes = asUint8Array(raw);
  if (!bytes || bytes.byteLength !== length) {
    throw new Nexus61xLightingError(
      `${label} 必须恰为 ${length} 字节`,
      { code, details: { byteLength: bytes?.byteLength ?? null, expected: length } },
    );
  }
  return bytes;
}

/**
 * payload → 已校验的字节数组（每字节 0..255 整数）。
 * 注意：必须先校验原始值再落位，不能先 `Uint8Array.from`（会把 256/1.5 静默截断/取整）。
 * 数组、TypedArray、DataView、ArrayBuffer、可迭代对象均可。
 */
function toPayloadBytes(payload, maxLength) {
  let input = payload;
  if (payload instanceof DataView) {
    input = new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
  } else if (payload instanceof ArrayBuffer) {
    input = new Uint8Array(payload);
  }
  if (typeof input === 'string' || typeof input?.[Symbol.iterator] !== 'function') {
    throw new Nexus61xLightingError('payload 必须是可迭代的 0..255 整数', { code: 'INVALID_PAYLOAD' });
  }
  const bytes = [];
  for (const value of input) {
    if (bytes.length === maxLength) {
      throw new Nexus61xLightingError(`payload 不得超过 ${maxLength} 字节`, {
        code: 'INVALID_PAYLOAD', details: { maxLength },
      });
    }
    if (!Number.isInteger(value) || value < 0 || value > 255) {
      throw new Nexus61xLightingError('payload 字节必须是 0..255 的整数', {
        code: 'INVALID_PAYLOAD', details: { index: bytes.length, value },
      });
    }
    bytes.push(value);
  }
  return bytes;
}

function assertRw(rw) {
  if (rw !== LAMP_RW_READ && rw !== LAMP_RW_WRITE) {
    throw new Nexus61xLightingError('rw 必须是 1（读）或 2（写）', {
      code: 'INVALID_RW', details: { rw },
    });
  }
}

function assertSub(sub) {
  if (!Number.isInteger(sub) || sub < SUBF_BASE || sub > SUBF_CAPABILITIES) {
    throw new Nexus61xLightingError(`sub 必须是 ${SUBF_BASE}..${SUBF_CAPABILITIES} 的整数`, {
      code: 'INVALID_SUB',
      details: { sub },
    });
  }
}

/** sub 是否使用「包号」字段（saved / display 逐灯自定义，每包 14 色）。 */
function isPacketSub(sub) {
  return sub === SUBF_SAVED || sub === SUBF_DISPLAY;
}

// ─────────────────────────────────────────────────────────────────────────────
// 命令编码与应答解析
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 构造 64 字节下灯命令帧。
 * @param {{ rw: 1|2, sub: number, packet?: number, payload?: number[]|Uint8Array }} options
 *   - rw：1=读，2=写
 *   - sub：子功能（SUBF_*）
 *   - packet：仅 sub∈{3,4} 可为 0..5，否则必须 0
 *   - payload：≤ 56 字节，每字节 0..255；读取时省略（空）
 */
export function buildLowerLampQuery({ rw, sub, packet = 0, payload = [] } = {}) {
  assertRw(rw);
  assertSub(sub);
  const payloadBytes = toPayloadBytes(payload, NEXUS61X_LIGHTING_PAYLOAD_LENGTH);

  const maxPacket = isPacketSub(sub) ? 5 : 0;
  if (!Number.isInteger(packet) || packet < 0 || packet > maxPacket) {
    throw new Nexus61xLightingError(
      `packet 必须是 0..${maxPacket} 的整数（sub=${sub}）`,
      { code: 'INVALID_PACKET', details: { packet, sub, maxPacket } },
    );
  }

  if (rw === LAMP_RW_WRITE && (sub === SUBF_DISPLAY || sub === SUBF_CAPABILITIES)) {
    throw new Nexus61xLightingError('display（sub=4）和 capabilities（sub=5）只支持读取', {
      code: 'UNSUPPORTED_SUB',
      details: { rw, sub },
    });
  }

  const request = new Uint8Array(NEXUS61X_LIGHTING_FRAME_LENGTH);
  request.set([NEXUS61X_LOWER_LAMP_CMD, 0x01, rw, 0x06, 0x01, sub, packet]);
  request.set(payloadBytes, NEXUS61X_LIGHTING_HEADER_LENGTH);
  return request;
}

/**
 * 校验并解析 64 字节下灯应答。
 * @param {Uint8Array|DataView|ArrayBuffer|number[]} reply 设备应答
 * @param {Uint8Array} request 对应的 64 字节请求帧（`buildLowerLampQuery` 的产物）
 * @param {number} [payloadLength=0] 写入时传入请求 payload 长度以启用回显校验；读取时省略（0）
 * @returns {Uint8Array} `slice(7, 63)`（56 字节有效载荷）
 *
 * 校验：长度 64、前 7 字节回显、byte[63] 状态码为 0；写入且有 payload 时，
 * 应答 byte[7..] 必须回显 payload（设备确认写入）。
 */
export function parseLowerLampReply(reply, request, payloadLength = 0) {
  const bytes = normalizeNexus61xLightingReply(reply);
  if (bytes.byteLength !== NEXUS61X_LIGHTING_FRAME_LENGTH) {
    throw new Nexus61xLightingError(
      `下灯应答必须恰为 ${NEXUS61X_LIGHTING_FRAME_LENGTH} 字节`,
      { code: 'INVALID_REPLY_LENGTH', details: { byteLength: bytes.byteLength } },
    );
  }

  const requestBytes = requireBytes(request, NEXUS61X_LIGHTING_FRAME_LENGTH, '下灯请求帧', 'REPLY_MISMATCH');
  for (let index = 0; index < NEXUS61X_LIGHTING_HEADER_LENGTH; index += 1) {
    if (bytes[index] !== requestBytes[index]) {
      throw new Nexus61xLightingError(`下灯应答第 ${index} 字节与请求不一致`, {
        code: 'REPLY_MISMATCH',
        details: { index, expected: requestBytes[index], actual: bytes[index] },
      });
    }
  }

  const status = bytes[NEXUS61X_LIGHTING_FRAME_LENGTH - 1];
  if (status !== 0) {
    throw new Nexus61xLightingError(
      `下灯命令失败：状态码 ${status}（${REPLY_STATUS[status] ?? '未知状态码'}）`,
      { code: 'STATUS_ERROR', details: { status, statusLabel: REPLY_STATUS[status] ?? null } },
    );
  }

  if (!Number.isInteger(payloadLength) || payloadLength < 0 || payloadLength > NEXUS61X_LIGHTING_PAYLOAD_LENGTH) {
    throw new Nexus61xLightingError('payloadLength 必须是 0..56 的整数', {
      code: 'INVALID_PAYLOAD', details: { payloadLength },
    });
  }
  if (requestBytes[2] === LAMP_RW_WRITE) {
    for (let index = 0; index < payloadLength; index += 1) {
      const offset = NEXUS61X_LIGHTING_HEADER_LENGTH + index;
      if (bytes[offset] !== requestBytes[offset]) {
        throw new Nexus61xLightingError(`下灯 payload 回显第 ${index} 字节不一致（设备未确认写入）`, {
          code: 'REPLY_MISMATCH',
          details: { payloadIndex: index, expected: requestBytes[offset], actual: bytes[offset] },
        });
      }
    }
  }

  return bytes.slice(
    NEXUS61X_LIGHTING_HEADER_LENGTH,
    NEXUS61X_LIGHTING_FRAME_LENGTH - 1,
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Aura 通用命令与双灯开关（id=5）
// ─────────────────────────────────────────────────────────────────────────────

function auraHeader(rw, id) {
  assertRw(rw);
  if (!Number.isInteger(id) || id < 0 || id > 6) {
    throw new Nexus61xLightingError('Aura id 必须是 0..6 的整数', {
      code: 'INVALID_AURA_ID', details: { id },
    });
  }
  return [0x0a, 0x01, rw, id];
}

/** 四字节帧头后跟最多 60 个 payload 字节，填零到 64 字节。 */
export function buildAuraCommand({ rw, id, payload = [] } = {}) {
  const header = auraHeader(rw, id);
  const request = new Uint8Array(NEXUS61X_LIGHTING_FRAME_LENGTH);
  request.set(header);
  request.set(toPayloadBytes(payload, request.length - header.length), header.length);
  return request;
}

/** Aura 应答长度可变，仅检查至少 5 字节与四字节帧头；不套用下灯 byte[63] 状态码。 */
export function parseAuraReply(reply, { rw, id } = {}) {
  const header = auraHeader(rw, id);
  const bytes = normalizeNexus61xLightingReply(reply);
  if (bytes.length < 5) {
    throw new Nexus61xLightingError('Aura 应答至少需要 5 字节', {
      code: 'INVALID_REPLY_LENGTH', details: { byteLength: bytes.length, minLength: 5 },
    });
  }
  for (const [index, expected] of header.entries()) {
    if (bytes[index] !== expected) {
      throw new Nexus61xLightingError(`Aura 应答第 ${index} 字节与请求不一致`, {
        code: 'REPLY_MISMATCH', details: { index, expected, actual: bytes[index] },
      });
    }
  }
  return bytes;
}

/** 只有 id=5 的读应答包含开关状态：byte[4] === 1 表示开启。 */
export function decodeDualColorState(reply) {
  const bytes = parseAuraReply(reply, { rw: LAMP_RW_READ, id: 5 });
  if (bytes.length < 13) {
    throw new Nexus61xLightingError('Aura 双灯开关回读至少需要 13 字节', {
      code: 'INVALID_REPLY_LENGTH', details: { byteLength: bytes.length, minLength: 13 },
    });
  }
  return { enabled: bytes[4] === 1 };
}

// ─────────────────────────────────────────────────────────────────────────────
// 能力探测 `$r`（Qr t=1 n=5）解析
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 解析 `$r` 能力回读的 56 字节载荷，逐项校验 V1.2 下灯独立配色能力。
 * 任一不匹配抛 `FIRMWARE_V12_UNSUPPORTED`（固件未确认 V1.2 下灯独立配色能力）。
 */
export function parseCapabilities(bytes56) {
  const s = requireBytes(bytes56, NEXUS61X_LIGHTING_PAYLOAD_LENGTH, '能力回读载荷', 'FIRMWARE_V12_UNSUPPORTED');
  const fail = (field, expected, actual) => {
    throw new Nexus61xLightingError(
      `NEXUS61X 下灯固件未确认 V1.2 独立配色能力：${field} = ${actual}，期望 ${expected}`,
      { code: 'FIRMWARE_V12_UNSUPPORTED', details: { field, expected, actual } },
    );
  };

  if (s[0] !== 2) fail('version', 2, s[0]);
  for (let index = 1; index <= 5; index += 1) {
    if (s[index] !== 0 && s[index] !== 1) fail(`flag[${index}]`, '0|1', s[index]);
  }
  const fixed = [
    [6, NEXUS61X_LOWER_GRID.cols, 'cols'],
    [7, NEXUS61X_LOWER_GRID.rows, 'rows'],
    [8, NEXUS61X_LOWER_GRID.slots, 'slots'],
    [9, 0, 'reserved9'],
    [10, NEXUS61X_LOWER_GRID.colorsPerPacket, 'colorsPerPacket'],
    [11, NEXUS61X_LOWER_GRID.packets, 'packets'],
    [13, 1, 'reserved13'],
  ];
  for (const [index, expected, field] of fixed) {
    if (s[index] !== expected) fail(field, expected, s[index]);
  }
  if (s[12] !== 20 && s[12] !== 21) fail('effects', '20|21', s[12]);

  return {
    version: 2,
    dualColorEnabled: s[1] === 1,
    decorateSynced: s[2] === 1,
    musicActive: s[3] === 1,
    initialized: s[4] === 1,
    followingUpper: s[5] === 1,
    rows: NEXUS61X_LOWER_GRID.rows,
    cols: NEXUS61X_LOWER_GRID.cols,
    slots: NEXUS61X_LOWER_GRID.slots,
    colorsPerPacket: NEXUS61X_LOWER_GRID.colorsPerPacket,
    packets: NEXUS61X_LOWER_GRID.packets,
    effects: s[12],
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// base / palette / correction / saved 逐灯自定义 编解码
// ─────────────────────────────────────────────────────────────────────────────

function toOpenIndex(value) {
  if (typeof value === 'number') {
    if (Number.isInteger(value) && value >= 0 && value <= 3) return value;
    throw new Nexus61xLightingError('open 必须是 0..3（或 Close/OpenDown/OpenUp/Open）', {
      code: 'INVALID_BASE',
      details: { open: value },
    });
  }
  const index = OPEN_INDEX.indexOf(value);
  if (index < 0) {
    throw new Nexus61xLightingError('open 必须是 Close/OpenDown/OpenUp/Open（或 0..3）', {
      code: 'INVALID_BASE',
      details: { open: value },
    });
  }
  return index;
}

function toDirectionIndex(value) {
  if (typeof value === 'number') {
    if (value === 0 || value === 1) return value;
    throw new Nexus61xLightingError('direction 必须是 0/1（或 Forward/Backward）', {
      code: 'INVALID_BASE',
      details: { direction: value },
    });
  }
  const index = DIRECTION_INDEX.indexOf(value);
  if (index < 0) {
    throw new Nexus61xLightingError('direction 必须是 Forward/Backward（或 0/1）', {
      code: 'INVALID_BASE',
      details: { direction: value },
    });
  }
  return index;
}

function assertInRange(value, min, max, name, code) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Nexus61xLightingError(`${name} 必须是 ${min}..${max} 的整数`, {
      code,
      details: { [name]: value, min, max },
    });
  }
  return n;
}

/**
 * base 编码（`ei`）：`[open, mode, luminance, speed, direction, selectStaticColor]` 共 6 字节。
 * open 接受 0..3 或 Close/OpenDown/OpenUp/Open；direction 接受 0/1 或 Forward/Backward；
 * mode 必须 0..(maxEffects-1)；luminance/speed 0..100；selectStaticColor 0..7。
 */
export function encodeLowerBase(
  { open = 0, mode = 0, luminance = 0, speed = 0, direction = 0, selectStaticColor = 0 } = {},
  maxEffects = 21,
) {
  if (!Number.isInteger(maxEffects) || maxEffects < 1 || maxEffects > 21) {
    throw new Nexus61xLightingError('maxEffects 必须是 1..21 的整数', {
      code: 'INVALID_BASE',
      details: { maxEffects },
    });
  }
  const openIndex = toOpenIndex(open);
  const modeIndex = assertInRange(mode, 0, maxEffects - 1, 'mode', 'INVALID_BASE');
  const luminanceIndex = assertInRange(luminance, 0, 100, 'luminance', 'INVALID_BASE');
  const speedIndex = assertInRange(speed, 0, 100, 'speed', 'INVALID_BASE');
  const directionIndex = toDirectionIndex(direction);
  const colorIndex = assertInRange(selectStaticColor, 0, 7, 'selectStaticColor', 'INVALID_BASE');
  return new Uint8Array([openIndex, modeIndex, luminanceIndex, speedIndex, directionIndex, colorIndex]);
}

/** base 解码：6 字节 → `{ open, mode, luminance, speed, direction, selectStaticColor }`（open/direction 为数值）。 */
export function decodeLowerBase(bytes6) {
  const b = requireBytes(bytes6, 6, 'base 载荷', 'INVALID_BASE');
  return {
    open: b[0],
    mode: b[1],
    luminance: b[2],
    speed: b[3],
    direction: b[4],
    selectStaticColor: b[5],
  };
}

/** 归一化 `{R,G,B}` 颜色对象（0..255 整数）。 */
function normalizeRgbColor(color, label, code) {
  if (!color || typeof color !== 'object') {
    throw new Nexus61xLightingError(`${label} 必须是 {R,G,B} 对象`, { code, details: { color } });
  }
  const R = assertInRange(color.R ?? 0, 0, 255, 'R', code);
  const G = assertInRange(color.G ?? 0, 0, 255, 'G', code);
  const B = assertInRange(color.B ?? 0, 0, 255, 'B', code);
  return { R, G, B };
}

/**
 * palette 编码（`ni`）：8 色，每色 `{R,G,B}` → `[B,G,R,255]`，共 32 字节。
 */
export function encodePalette(colors8) {
  if (!Array.isArray(colors8) || colors8.length !== 8) {
    throw new Nexus61xLightingError('palette 必须恰为 8 个颜色', {
      code: 'INVALID_PALETTE',
      details: { length: Array.isArray(colors8) ? colors8.length : null },
    });
  }
  const bytes = new Uint8Array(32);
  colors8.forEach((color, index) => {
    const { R, G, B } = normalizeRgbColor(color, `palette[${index}]`, 'INVALID_PALETTE');
    const offset = index * 4;
    bytes[offset] = B;
    bytes[offset + 1] = G;
    bytes[offset + 2] = R;
    bytes[offset + 3] = 255;
  });
  return bytes;
}

/** palette 解码（`ri`）：32 字节 → 8 色 `{R,G,B}`（忽略固定 255 位）。 */
export function decodePalette(bytes32) {
  const b = requireBytes(bytes32, 32, 'palette 载荷', 'INVALID_PALETTE');
  const colors = [];
  for (let index = 0; index < 8; index += 1) {
    const offset = index * 4;
    colors.push({ R: b[offset + 2], G: b[offset + 1], B: b[offset] });
  }
  return colors;
}

/** correction 编码（`fi`）：`{R,G,B}` → `[R,G,B]`（3 字节，注意是 RGB 序而非 BGR）。 */
export function encodeCorrection({ R = 0, G = 0, B = 0 } = {}) {
  const rgb = normalizeRgbColor({ R, G, B }, 'correction', 'INVALID_CORRECTION');
  return new Uint8Array([rgb.R, rgb.G, rgb.B]);
}

/** correction 解码：3 字节 → `{R,G,B}`。 */
export function decodeCorrection(bytes3) {
  const b = requireBytes(bytes3, 3, 'correction 载荷', 'INVALID_CORRECTION');
  return { R: b[0], G: b[1], B: b[2] };
}

/**
 * saved 逐灯自定义包编码（`di` 中 palette 之外的部分）：
 * 14 色 × 4 字节 `[B,G,R,isCustom?255:0]` = 56 字节（共 6 包，84 灯位）。
 */
export function encodeCustomPacket(colors14) {
  if (!Array.isArray(colors14) || colors14.length !== NEXUS61X_LOWER_GRID.colorsPerPacket) {
    throw new Nexus61xLightingError(`逐灯自定义包必须恰为 ${NEXUS61X_LOWER_GRID.colorsPerPacket} 个颜色`, {
      code: 'INVALID_CUSTOM_PACKET',
      details: { length: Array.isArray(colors14) ? colors14.length : null },
    });
  }
  const bytes = new Uint8Array(NEXUS61X_LIGHTING_PAYLOAD_LENGTH);
  colors14.forEach((color, index) => {
    const { R, G, B } = normalizeRgbColor(color, `customPacket[${index}]`, 'INVALID_CUSTOM_PACKET');
    const isCustom = color.isCustom === true || color.isCustom === 1;
    const offset = index * 4;
    bytes[offset] = B;
    bytes[offset + 1] = G;
    bytes[offset + 2] = R;
    bytes[offset + 3] = isCustom ? 255 : 0;
  });
  return bytes;
}

/**
 * 逐灯自定义包解码（`ii`）：56 字节 → 14 色 `{R,G,B,isCustom}`。
 * 校验每组第 4 字节仅 0 或 255；`isCustom = byte[n*4+3] === 255`。
 */
export function decodeCustomPacket(bytes56) {
  const b = requireBytes(bytes56, NEXUS61X_LIGHTING_PAYLOAD_LENGTH, '逐灯自定义包', 'INVALID_CUSTOM_PACKET');
  const colors = [];
  for (let index = 0; index < NEXUS61X_LOWER_GRID.colorsPerPacket; index += 1) {
    const offset = index * 4;
    const flag = b[offset + 3];
    if (flag !== 0 && flag !== 255) {
      throw new Nexus61xLightingError(`逐灯自定义包第 ${offset + 3} 字节必须是 0 或 255`, {
        code: 'INVALID_CUSTOM_PACKET',
        details: { index, byte: flag },
      });
    }
    colors.push({ R: b[offset + 2], G: b[offset + 1], B: b[offset], isCustom: flag === 255 });
  }
  return colors;
}

/** display 区的 [B,G,R,flag] 不同于 saved，flag 是原始字节，不推断为 isCustom。 */
export function decodeDisplayPacket(bytes56) {
  const bytes = requireBytes(bytes56, NEXUS61X_LIGHTING_PAYLOAD_LENGTH, 'display 载荷', 'INVALID_DISPLAY_PACKET');
  const colors = [];
  for (let offset = 0; offset < bytes.length; offset += 4) {
    colors.push({ R: bytes[offset + 2], G: bytes[offset + 1], B: bytes[offset], flag: bytes[offset + 3] });
  }
  return colors;
}

// ─────────────────────────────────────────────────────────────────────────────
// 上灯逐键颜色的灯位地址（走公开 SDK setLightingCustom / getLightingCustom）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 上灯灯位地址空间固定为 6 行 × 21 列（官方驱动给主键盘写逐键颜色时固定用 `Ne = {rows:6, cols:21}`）。
 * SDK 把矩阵摊平后每 15 个灯位一包、固定发 9 包；异常时把 Error 对象当作返回值。
 *
 * NEXUS61X 真机验证（固件 0.0.8.0）：
 * - 地址 = 行 × 21 + 列；灯位行号 = 按键电气行号（1..5，第 0 行没有键），列号 = 电气列槽位。
 * - 每行只有前 14 列有灯，后 7 列写入不生效、读回为黑。
 * - 直接把设备上报的 6×14 摊平只会填到地址空间的前 4 行（表现为最下面两排不变色）。
 */
export const NEXUS61X_UPPER_ADDRESS = Object.freeze({ rows: 6, cols: 21, slots: 126, slotsPerPacket: 15, packets: 9 });

const EMPTY_UPPER_SLOT = Object.freeze({ R: 0, G: 0, B: 0, isCustom: false });

function cloneUpperSlot(slot) {
  if (!slot || typeof slot !== 'object') return { ...EMPTY_UPPER_SLOT };
  return { R: slot.R | 0, G: slot.G | 0, B: slot.B | 0, isCustom: slot.isCustom === true };
}

/**
 * 把逻辑灯位矩阵（行 = 电气行，列 = 电气列槽位）放进 6×21 地址空间。
 * 超出矩阵范围的位置写「非自定义」的黑色；传入 6×21 时等价于逐格复制。
 */
export function buildUpperAddressMatrix(
  data,
  { rows = data?.length ?? 0, cols = data?.[0]?.length ?? 0, address = NEXUS61X_UPPER_ADDRESS } = {},
) {
  return Array.from({ length: address.rows }, (_, r) =>
    Array.from({ length: address.cols }, (_, c) =>
      (r < rows && c < cols ? cloneUpperSlot(data[r][c]) : { ...EMPTY_UPPER_SLOT })));
}

/**
 * 从 SDK 读回的地址空间数据里按 21 列步幅取回 rows×cols 的逻辑灯位矩阵。
 * `matrix` 可以是任意 rows×cols 分组（SDK 只是按请求的行列数重新切分，摊平顺序不变）。
 */
export function sliceUpperAddressMatrix(
  matrix,
  { rows = NEXUS61X_LOWER_GRID.rows, cols = NEXUS61X_LOWER_GRID.cols, address = NEXUS61X_UPPER_ADDRESS } = {},
) {
  const flat = Array.isArray(matrix) ? matrix.flat() : [];
  return Array.from({ length: rows }, (_, r) =>
    Array.from({ length: cols }, (_, c) => cloneUpperSlot(flat[r * address.cols + c])));
}
