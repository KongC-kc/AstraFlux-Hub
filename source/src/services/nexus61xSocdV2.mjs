/**
 * NEXUS61X SOCD V2 (three-key group) client.
 *
 * Pure logic: no React, no DOM and no SDK import. The transport is injected so
 * the complete byte sequence (3 writes + 3 commit checks, rollback clears and
 * optional read-back) can be unit-tested in Node against a fake device.
 *
 * Protocol (official public web configurator, verified byte-by-byte):
 *   write   [06 02 row col 0A rowA colA rowB colB kc@9 kcA@11 kcB@13 delay@15 mode@17]
 *           → 64-byte reply whose first 18 bytes equal the request.
 *   commit  [06 01 row col] → equals that key's write record bytes 0..17 with byte[1] = 1.
 *   read    [06 01 row col] → 64 bytes, echo of the first 4 bytes; byte[4] !== 0A ⇒ not a SOCD V2 key.
 *   clear   [06 02 row col 00] → echo of the first 5 bytes.
 *
 * Following the official flow, no parameter save (GFSParamSave / paramSave /
 * saveHigherKey) is ever issued; a failed write clears the three keys instead.
 *
 * Gate for write/clear: exact NEXUS61X identity AND appVersion >= 0.0.6.0
 * (major > 0 || minor > 0 || patch >= 6). Reads only require the identity.
 * `assertWritable()` runs before every write/clear (never before a read).
 */
import {
  NEXUS61X_SOCD_V2_BEHAVIORS,
  assertNexus61XSocdV2Reply,
  buildNexus61XSocdV2ClearRequest,
  buildNexus61XSocdV2ReadRequest,
  buildNexus61XSocdV2WriteRecords,
  decodeNexus61XSocdV2Record,
  isNexus61XDevice,
  nexus61xSocdV2BehaviorFromMode,
  supportsNexus61XSocdV2,
} from '../constants/nexus61x.mjs';

export const NEXUS61X_SOCD_V2_ERROR_CODES = Object.freeze({
  NO_DEVICE: 'NO_DEVICE',
  NOT_NEXUS61X: 'NOT_NEXUS61X',
  FIRMWARE_UNSUPPORTED: 'FIRMWARE_UNSUPPORTED',
  READ_ONLY: 'READ_ONLY',
  INVALID_BINDING: 'INVALID_BINDING',
  INVALID_KEY: 'INVALID_KEY',
  NO_REPLY: 'NO_REPLY',
  REPLY_MISMATCH: 'REPLY_MISMATCH',
  UNSUPPORTED_RECORD: 'UNSUPPORTED_RECORD',
  TRANSPORT: 'TRANSPORT',
  WRITE_FAILED: 'WRITE_FAILED',
  CLEAR_FAILED: 'CLEAR_FAILED',
});

/** Step names reported on errors: gate | validate | write | commit | rollback-clear | read | clear | readback */
export class Nexus61xSocdV2Error extends Error {
  constructor(message, { code = 'TRANSPORT', step = null, cause, details = null } = {}) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'Nexus61xSocdV2Error';
    this.code = code;
    this.step = step;
    this.details = details;
  }
}

/** USB HID usage IDs for the labels / ids used by the Hub key layouts. */
const HID_KEYCODES_BY_ID = {
  Escape: 0x29, Enter: 0x28, Backspace: 0x2a, Tab: 0x2b, CapsLock: 0x39, Space: 0x2c,
  Minus: 0x2d, Equal: 0x2e, BracketLeft: 0x2f, BracketRight: 0x30, Backslash: 0x31,
  Semicolon: 0x33, Quote: 0x34, Comma: 0x36, Period: 0x37, Slash: 0x38,
  ControlLeft: 0xe0, ControlRight: 0xe4, ShiftLeft: 0xe1, ShiftRight: 0xe5,
  AltLeft: 0xe2, AltRight: 0xe6, MetaLeft: 0xe3, MetaRight: 0xe7, ContextMenu: 0x65,
  Insert: 0x49, Home: 0x4a, PageUp: 0x4b, Delete: 0x4c, End: 0x4d, PageDown: 0x4e,
  ArrowRight: 0x4f, ArrowLeft: 0x50, ArrowDown: 0x51, ArrowUp: 0x52, NumLock: 0x53, NumpadEnter: 0x58,
};
for (let i = 0; i < 26; i += 1) HID_KEYCODES_BY_ID[`Key${String.fromCharCode(65 + i)}`] = 0x04 + i;
HID_KEYCODES_BY_ID.Digit0 = 0x27;
for (let i = 1; i <= 9; i += 1) HID_KEYCODES_BY_ID[`Digit${i}`] = 0x1d + i;
for (let i = 1; i <= 12; i += 1) HID_KEYCODES_BY_ID[`F${i}`] = 0x39 + i;

const HID_KEYCODES_BY_LABEL = {
  Esc: 0x29, Escape: 0x29, Enter: 0x28, Backspace: 0x2a, Tab: 0x2b, Space: 0x2c, Caps: 0x39, CapsLock: 0x39,
  Shift: 0xe1, Ctrl: 0xe0, Alt: 0xe2, Win: 0xe3, Menu: 0x65,
  'L-Ctrl': 0xe0, 'R-Ctrl': 0xe4, 'L-Shift': 0xe1, 'R-Shift': 0xe5, 'L-Alt': 0xe2, 'R-Alt': 0xe6,
  'L-Gui': 0xe3, 'R-Gui': 0xe7,
  '-': 0x2d, '-_': 0x2d, '=': 0x2e, '=+': 0x2e, '[': 0x2f, '[{': 0x2f, ']': 0x30, ']}': 0x30,
  '\\': 0x31, '\\|': 0x31, ';': 0x33, '::': 0x33, "'": 0x34, '\'"': 0x34, ',': 0x36, ',<': 0x36,
  '.': 0x37, '.>': 0x37, '/': 0x38, '/?': 0x38,
};
for (let i = 0; i < 26; i += 1) HID_KEYCODES_BY_LABEL[String.fromCharCode(65 + i)] = 0x04 + i;
for (let i = 0; i <= 9; i += 1) HID_KEYCODES_BY_LABEL[String(i)] = i === 0 ? 0x27 : 0x1d + i;
for (let i = 1; i <= 12; i += 1) HID_KEYCODES_BY_LABEL[`F${i}`] = 0x39 + i;

const FN_KEY_PATTERN = /^(fn|fn\d|m[0-9]|_fn\d*)$/i;

/**
 * Resolve the USB HID keycode that goes into a SOCD V2 record for a layout key.
 * Accepts a layout key `{ id, label, keycode? }` or a plain id/label string.
 * Returns `null` when no HID usage exists (e.g. the Fn layer key).
 */
export function resolveNexus61xHidKeyCode(keyish) {
  if (keyish == null) return null;
  if (typeof keyish === 'object') {
    for (const field of ['keycode', 'hidCode', 'usbCode', 'usage']) {
      const value = Number(keyish[field]);
      if (Number.isInteger(value) && value >= 0 && value <= 0xffff) return value;
    }
  }
  const candidates = typeof keyish === 'object' ? [keyish.id, keyish.label] : [keyish];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate) continue;
    // Layer/function keys have no USB HID usage; never guess one from their first letter.
    if (FN_KEY_PATTERN.test(candidate)) return null;
    const upper = candidate.toUpperCase();
    const direct = [HID_KEYCODES_BY_ID[candidate], HID_KEYCODES_BY_LABEL[candidate], HID_KEYCODES_BY_LABEL[upper]]
      .find((code) => code !== undefined);
    if (direct !== undefined) return direct;
    // Key-cap labels such as "1!" / "2@" name one HID key plus its shifted symbol.
    if (/^[A-Za-z0-9][^\sA-Za-z0-9]+$/.test(candidate) && HID_KEYCODES_BY_LABEL[candidate.charAt(0)] !== undefined) {
      return HID_KEYCODES_BY_LABEL[candidate.charAt(0)];
    }
  }
  return null;
}

/** Map a decoded mode byte to the vendor behavior name (`last-input` … `neutral`). */
export function nexus61xSocdV2Behavior(mode) {
  return nexus61xSocdV2BehaviorFromMode(mode);
}

/**
 * Index (0|1) of the key that holds the absolute priority for a decoded mode,
 * or `null` when the mode is not a priority mode. Mode 1 ⇒ the record's own key
 * (list index 0) is the priority key; mode 2 ⇒ the first related key (index 1).
 */
export function nexus61xSocdV2PriorityIndex(mode) {
  if (mode === 1) return 0;
  if (mode === 2) return 1;
  return null;
}

/** Accepts Uint8Array, DataView, ArrayBuffer, array-likes; rejects empty replies. */
export function normalizeNexus61xSocdV2Reply(raw) {
  if (raw instanceof Uint8Array) return raw;
  if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (Array.isArray(raw)) return Uint8Array.from(raw);
  if (raw && typeof raw[Symbol.iterator] === 'function' && typeof raw !== 'string') return Uint8Array.from(raw);
  throw new Nexus61xSocdV2Error(
    'NEXUS61X SOCD V2 device reply is empty (timeout or no input report)',
    { code: 'NO_REPLY', details: { received: raw === null ? 'null' : typeof raw } },
  );
}

function toIntegerCoord(value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 && number <= 0xff ? number : null;
}

function normalizeCoords(key) {
  if (!key || typeof key !== 'object') return null;
  const row = toIntegerCoord(key.row);
  const col = toIntegerCoord(key.col);
  return row === null || col === null ? null : { row, col };
}

function coordSet(sourceKeys) {
  return new Set((sourceKeys ?? []).map((key) => `${key.row}:${key.col}`));
}

/** True when both bindings address exactly the same three (row,col) positions. */
export function sameNexus61xSocdV2KeySet(a, b) {
  const left = coordSet(a?.sourceKeys);
  const right = coordSet(b?.sourceKeys);
  if (left.size === 0 || left.size !== right.size) return false;
  for (const coord of left) if (!right.has(coord)) return false;
  return true;
}

function describeTarget(step, keyIndex, key) {
  const where = key && Number.isInteger(key.row) ? ` for key ${key.id ?? `#${keyIndex}`} (row ${key.row}, col ${key.col})` : '';
  return `step "${step}"${where}`;
}

function assessGate(getDevice, getAppVersion) {
  let device = null;
  try { device = getDevice?.() ?? null; } catch { device = null; }
  if (!device) {
    return { ok: false, reason: 'NO_DEVICE', device: null, appVersion: null, isNexus61x: false, identityOk: false, firmwareOk: false };
  }
  let appVersion = null;
  try { appVersion = getAppVersion?.() ?? null; } catch { appVersion = null; }
  if (typeof appVersion === 'string') appVersion = appVersion.trim() || null;
  else if (appVersion != null) appVersion = String(appVersion);
  const isNexus61x = isNexus61XDevice(device);
  const identityOk = isNexus61x;
  const firmwareOk = identityOk && supportsNexus61XSocdV2(device, appVersion);
  const parseable = typeof appVersion === 'string' && /^\s*v?\d+\.\d+\.\d+/i.test(appVersion);
  let reason = null;
  if (!identityOk) reason = 'NOT_NEXUS61X';
  else if (!appVersion || !parseable) reason = 'FIRMWARE_UNKNOWN';
  else if (!firmwareOk) reason = 'FIRMWARE_UNSUPPORTED';
  return { ok: firmwareOk, reason, device, appVersion, isNexus61x, identityOk, firmwareOk };
}

/**
 * Field-by-field comparison of a decoded read-back record with the write record
 * that was sent for the same key. Returns an array of mismatch descriptors.
 * `decoded` may be `null` (key is not a SOCD V2 key) or `undefined` (undecodable).
 */
export function compareNexus61XSocdV2Record(decoded, record, { keyIndex = 0, key = null } = {}) {
  const id = key?.id ?? `#${keyIndex}`;
  if (decoded === null) {
    return [{ keyIndex, id, field: 'record', expected: 'SOCD V2 record (0x0A)', actual: 'not a SOCD V2 key' }];
  }
  if (decoded === undefined) {
    return [{ keyIndex, id, field: 'mode', expected: '0..3', actual: 'unsupported' }];
  }
  const view = new DataView(record.buffer, record.byteOffset, record.byteLength);
  const expected = {
    relatedA: { row: record[5], col: record[6] },
    relatedB: { row: record[7], col: record[8] },
    keycode0: view.getUint16(9, true),
    keycode1: view.getUint16(11, true),
    keycode2: view.getUint16(13, true),
    delay: view.getUint16(15, true),
    mode: record[17],
  };
  const actual = {
    relatedA: decoded.keys[1],
    relatedB: decoded.keys[2],
    keycode0: decoded.keycodes[0],
    keycode1: decoded.keycodes[1],
    keycode2: decoded.keycodes[2],
    delay: decoded.delay,
    mode: decoded.mode,
  };
  const mismatches = [];
  for (const field of Object.keys(expected)) {
    const want = expected[field];
    const got = actual[field];
    const equal = typeof want === 'object'
      ? want.row === got?.row && want.col === got?.col
      : want === got;
    if (!equal) mismatches.push({ keyIndex, id, field, expected: want, actual: got ?? null });
  }
  return mismatches;
}

function toBinding(decoded, activeKey, resolveKeyId) {
  const keys = decoded.keys.map((key, index) => {
    const coords = normalizeCoords(key) ?? { row: key?.row, col: key?.col };
    let id = typeof key?.id === 'string' && key.id ? key.id : null;
    if (!id && typeof resolveKeyId === 'function') {
      try { id = resolveKeyId(coords.row, coords.col) || null; } catch { id = null; }
    }
    if (!id) id = `R${coords.row}C${coords.col}`;
    return { id, row: coords.row, col: coords.col, keycode: decoded.keycodes[index] };
  });
  return {
    keys,
    mode: decoded.mode,
    behavior: nexus61xSocdV2Behavior(decoded.mode),
    priorityIndex: nexus61xSocdV2PriorityIndex(decoded.mode),
    delay: decoded.delay,
  };
}

/**
 * @param {{ send: Function, getDevice?: Function, getAppVersion?: Function,
 *           assertWritable?: Function, resolveKeyId?: Function, timeout?: number }} deps
 *   send(packet, undefined, timeout?) → Promise<Uint8Array | DataView | null>
 *   (i.e. a bound `keyboardService.sdk.sendCustomProtocol`).
 */
export function createNexus61XSocdV2Client({
  send,
  getDevice = () => null,
  getAppVersion = () => null,
  assertWritable = () => {},
  resolveKeyId = null,
  timeout,
} = {}) {
  if (typeof send !== 'function') {
    throw new TypeError('createNexus61XSocdV2Client requires a send(packet) transport function');
  }
  const hasTimeout = Number.isFinite(timeout) && timeout > 0;

  /** Identity + firmware snapshot for UI badges; performs no I/O and never throws. */
  function getGateState() {
    return assessGate(getDevice, getAppVersion);
  }

  function assertIdentity(step) {
    const state = getGateState();
    if (state.reason === 'NO_DEVICE') {
      throw new Nexus61xSocdV2Error(`No NEXUS61X device is connected (${step} refused)`, { code: 'NO_DEVICE', step: 'gate', details: { ...state, operation: step } });
    }
    if (!state.identityOk) {
      throw new Nexus61xSocdV2Error(
        `The connected device is not a NEXUS61X (expected VID:PID 0x1CA6:0x6A07 or a Nexus61X model name); ${step} refused`,
        { code: 'NOT_NEXUS61X', step: 'gate', details: { ...state, operation: step } },
      );
    }
    return state;
  }

  function assertGate(step) {
    const state = assertIdentity(step);
    if (!state.firmwareOk) {
      const reason = state.reason === 'FIRMWARE_UNKNOWN'
        ? (state.appVersion
          ? `Firmware version "${state.appVersion}" is not a recognizable major.minor.patch version`
          : 'Firmware version (appVersion) was not read from the device')
        : `Firmware ${state.appVersion} does not support SOCD V2 (0.0.6.0 or later is required)`;
      throw new Nexus61xSocdV2Error(
        `${reason}; ${step} refused`,
        { code: 'FIRMWARE_UNSUPPORTED', step: 'gate', details: { ...state, operation: step } },
      );
    }
    return state;
  }

  async function assertWritableStep(step) {
    try {
      await assertWritable();
    } catch (err) {
      throw new Nexus61xSocdV2Error(
        `NEXUS61X SOCD V2 ${step} refused: ${err?.message || 'read-only mode'}`,
        { code: 'READ_ONLY', step, cause: err },
      );
    }
  }

  async function exchange(packet, expectedPrefix, step, keyIndex = null, key = null) {
    const where = describeTarget(step, keyIndex, key);
    let raw;
    try {
      raw = hasTimeout ? await send(packet, undefined, timeout) : await send(packet);
    } catch (err) {
      if (err instanceof Nexus61xSocdV2Error) throw err;
      throw new Nexus61xSocdV2Error(`NEXUS61X SOCD V2 ${where}: transport failed (${err?.message || err})`, {
        code: 'TRANSPORT', step, cause: err, details: { keyIndex, key, packet: Array.from(packet.slice(0, 18)) },
      });
    }
    let reply;
    try {
      reply = normalizeNexus61xSocdV2Reply(raw);
    } catch (err) {
      throw new Nexus61xSocdV2Error(`NEXUS61X SOCD V2 ${where}: ${err.message}`, {
        code: 'NO_REPLY', step, cause: err, details: { keyIndex, key, ...err.details },
      });
    }
    try {
      assertNexus61XSocdV2Reply(reply, expectedPrefix);
    } catch (err) {
      throw new Nexus61xSocdV2Error(`NEXUS61X SOCD V2 ${where}: ${err.message}`, {
        code: 'REPLY_MISMATCH',
        step,
        cause: err,
        details: {
          keyIndex,
          key,
          byteLength: reply.byteLength,
          expected: Array.from(expectedPrefix),
          actual: Array.from(reply.slice(0, expectedPrefix.length)),
        },
      });
    }
    return reply;
  }

  function buildReadRequest(key, step) {
    try {
      return buildNexus61XSocdV2ReadRequest(normalizeCoords(key) ?? {});
    } catch (err) {
      throw new Nexus61xSocdV2Error(`Invalid NEXUS61X SOCD V2 key (row/col must be 0..255 integers)`, {
        code: 'INVALID_KEY', step, cause: err, details: { key },
      });
    }
  }

  function buildClearPacket(key, step) {
    try {
      return buildNexus61XSocdV2ClearRequest(normalizeCoords(key) ?? {});
    } catch (err) {
      throw new Nexus61xSocdV2Error('Invalid NEXUS61X SOCD V2 key (row/col must be 0..255 integers)', {
        code: 'INVALID_KEY', step, cause: err, details: { key },
      });
    }
  }

  function decodeRecord(reply, key, step) {
    try {
      return decodeNexus61XSocdV2Record(reply, key);
    } catch (err) {
      throw new Nexus61xSocdV2Error(`NEXUS61X SOCD V2 ${describeTarget(step, 0, key)}: ${err.message}`, {
        code: 'UNSUPPORTED_RECORD', step, cause: err, details: { key, mode: reply[17] },
      });
    }
  }

  /**
   * Read one key's SOCD V2 record (identity gate only, never gated by read-only).
   * Resolves `null` when the key is not part of a SOCD V2 group, otherwise
   * `{ keys:[{id,row,col,keycode}×3], mode, behavior, priorityIndex, delay }`.
   */
  async function read(key) {
    const request = buildReadRequest(key, 'read');
    assertIdentity('read');
    const reply = await exchange(request, request.slice(0, 4), 'read', 0, key);
    const decoded = decodeRecord(reply, key, 'read');
    return decoded ? toBinding(decoded, key, resolveKeyId) : null;
  }

  /** One clear packet without re-running the gates (used by clear() and rollback). */
  async function clearRecord(key, step, keyIndex = 0) {
    const packet = buildClearPacket(key, step);
    return exchange(packet, packet.slice(0, 5), step, keyIndex, key);
  }

  /** Clear one key. Gate + read-only check, then a single clear packet. */
  async function clear(key) {
    const packet = buildClearPacket(key, 'clear');
    assertGate('clear');
    await assertWritableStep('clear');
    return exchange(packet, packet.slice(0, 5), 'clear', 0, key);
  }

  /**
   * Clear several keys (the panel's "clear this group"). Gate + read-only check
   * once, then one clear packet per key; every key is attempted even if an
   * earlier one fails. Throws CLEAR_FAILED when any key could not be cleared.
   */
  async function clearGroup(keys) {
    const list = Array.isArray(keys) ? keys : [keys];
    const packets = list.map((key) => buildClearPacket(key, 'clear'));
    assertGate('clear');
    await assertWritableStep('clear');
    const results = [];
    for (let index = 0; index < packets.length; index += 1) {
      try {
        await exchange(packets[index], packets[index].slice(0, 5), 'clear', index, list[index]);
        results.push({ key: list[index], ok: true });
      } catch (err) {
        results.push({ key: list[index], ok: false, error: err });
      }
    }
    const failures = results.filter((item) => !item.ok);
    if (failures.length > 0) {
      throw new Nexus61xSocdV2Error(
        `NEXUS61X SOCD V2 clear failed for ${failures.length}/${results.length} key(s)`,
        { code: 'CLEAR_FAILED', step: 'clear', details: { results, failures: failures.map((item) => item.key) } },
      );
    }
    return { ok: true, results };
  }

  /**
   * Re-read the three keys and compare every record with the binding (or with
   * `records` when they were just written). Never throws for a mismatch; a
   * transport problem on a key is reported as that key's mismatch entry.
   */
  async function verify(binding, { records: providedRecords = null } = {}) {
    let records = providedRecords;
    if (!records) {
      try {
        records = buildNexus61XSocdV2WriteRecords(binding);
      } catch (err) {
        throw new Nexus61xSocdV2Error(`Invalid NEXUS61X SOCD V2 binding: ${err.message}`, {
          code: 'INVALID_BINDING', step: 'validate', cause: err,
        });
      }
    }
    assertIdentity('readback');
    const { sourceKeys } = binding;
    const mismatches = [];
    const readings = [];
    for (let index = 0; index < sourceKeys.length; index += 1) {
      const key = sourceKeys[index];
      const request = buildReadRequest(key, 'readback');
      let decoded;
      try {
        const reply = await exchange(request, request.slice(0, 4), 'readback', index, key);
        decoded = decodeRecord(reply, key, 'readback');
      } catch (err) {
        decoded = undefined;
        mismatches.push({ keyIndex: index, id: key.id, field: 'read', expected: '64-byte SOCD V2 reply', actual: err.message });
      }
      readings.push(decoded);
      if (decoded !== undefined) mismatches.push(...compareNexus61XSocdV2Record(decoded, records[index], { keyIndex: index, key }));
    }
    return { ok: mismatches.length === 0, mismatches, readings };
  }

  async function rollback(sourceKeys, previous) {
    const cleared = [];
    for (let index = 0; index < sourceKeys.length; index += 1) {
      try {
        await clearRecord(sourceKeys[index], 'rollback-clear', index);
        cleared.push({ key: sourceKeys[index], ok: true });
      } catch (err) {
        cleared.push({ key: sourceKeys[index], ok: false, error: err });
      }
    }
    let restore = null;
    if (previous && sameNexus61xSocdV2KeySet(previous, { sourceKeys })) {
      try {
        await write(previous, { readback: false, previous: null, _nested: true });
        restore = { ok: true };
      } catch (err) {
        restore = { ok: false, error: err };
      }
    }
    return { cleared, restore };
  }

  /**
   * Write a three-key group: validate (no I/O) → gate (no I/O) → read-only check
   * (no I/O) → 3 write records → 3 commit checks. On any failure the three keys
   * are cleared once each (errors ignored) and, when `previous` addresses the
   * same key set, the previous binding is replayed. The thrown error carries
   * `code: 'WRITE_FAILED'`, `step: 'write' | 'commit'` and `details.rollback`.
   * With `readback: true` the three records are re-read and compared afterwards.
   */
  async function write(binding, { readback = false, previous = null, _nested = false } = {}) {
    let records;
    try {
      records = buildNexus61XSocdV2WriteRecords(binding);
    } catch (err) {
      throw new Nexus61xSocdV2Error(`Invalid NEXUS61X SOCD V2 binding: ${err.message}`, {
        code: 'INVALID_BINDING', step: 'validate', cause: err,
      });
    }
    assertGate('write');
    await assertWritableStep('write');
    const { sourceKeys } = binding;
    let failure = null;
    try {
      for (let index = 0; index < records.length; index += 1) {
        await exchange(records[index], records[index].slice(0, 18), 'write', index, sourceKeys[index]);
      }
      for (let index = 0; index < sourceKeys.length; index += 1) {
        const request = buildReadRequest(sourceKeys[index], 'commit');
        const expected = records[index].slice(0, 18);
        expected[1] = 0x01;
        await exchange(request, expected, 'commit', index, sourceKeys[index]);
      }
    } catch (err) {
      failure = err;
    }
    if (failure) {
      const rollbackResult = await rollback(sourceKeys, previous);
      throw new Nexus61xSocdV2Error(
        `NEXUS61X SOCD V2 write failed at ${describeTarget(failure.step, failure.details?.keyIndex, failure.details?.key)}: ${failure.message}`,
        {
          code: 'WRITE_FAILED',
          step: failure.step,
          cause: failure,
          details: {
            failedStep: failure.step,
            underlyingCode: failure.code,
            keyIndex: failure.details?.keyIndex ?? null,
            key: failure.details?.key ?? null,
            rollback: rollbackResult,
          },
        },
      );
    }
    const result = { ok: true, records, readback: null };
    if (readback && !_nested) {
      try {
        result.readback = await verify(binding, { records });
      } catch (err) {
        result.readback = { ok: false, mismatches: [], error: err };
      }
    }
    return result;
  }

  return Object.freeze({ getGateState, read, write, verify, clear, clearGroup });
}
