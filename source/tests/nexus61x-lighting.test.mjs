// NEXUS61X 双灯 / 上下灯位独立调色 —— 纯逻辑编解码 + service 层读写/只读拦截测试（WP-F1）
//
// ① 纯函数直接 import nexuss61xLighting.mjs（Node 可解析，无 I/O）。
// ② 端到端用 Vite ssrLoadModule 加载真正的 keyboardService.js，用假 SDK 顶替 HID：
//    只验证新增下灯读写方法与只读拦截，测试进程绝不触碰 HID 设备。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import {
  DIRECTION_INDEX,
  LAMP_LOWER,
  LAMP_UPPER,
  LAMP_RW_READ,
  LAMP_RW_WRITE,
  buildAuraCommand,
  parseAuraReply,
  decodeDisplayPacket,
  decodeDualColorState,
  NEXUS61X_LIGHTING_ERROR_CODES,
  NEXUS61X_LIGHTING_FRAME_LENGTH,
  NEXUS61X_LIGHTING_HEADER_LENGTH,
  NEXUS61X_LIGHTING_PAYLOAD_LENGTH,
  NEXUS61X_LOWER_GRID,
  NEXUS61X_LOWER_LAMP_CMD,
  OPEN_INDEX,
  REPLY_STATUS,
  SUBF_BASE,
  SUBF_CAPABILITIES,
  SUBF_CORRECTION,
  SUBF_DISPLAY,
  SUBF_PALETTE,
  SUBF_SAVED,
  Nexus61xLightingError,
  buildLowerLampQuery,
  decodeCorrection,
  decodeCustomPacket,
  decodeLowerBase,
  decodePalette,
  encodeCorrection,
  encodeCustomPacket,
  encodeLowerBase,
  encodePalette,
  normalizeNexus61xLightingReply,
  parseCapabilities,
  parseLowerLampReply,
} from '../src/constants/nexus61xLighting.mjs';
import { WRITE_METHOD_NAMES } from '../src/services/readOnlyGuard.mjs';

// ─────────────────────────────────────────────────────────────────────────────
// 测试助手
// ─────────────────────────────────────────────────────────────────────────────

const CODES = NEXUS61X_LIGHTING_ERROR_CODES;

/** 构造一个 64 字节回显应答：前 7 字节回显，payload 回显（或按传入 payload），byte[63] = status。 */
function echoReply(request, { status = 0, payload = null } = {}) {
  const reply = new Uint8Array(NEXUS61X_LIGHTING_FRAME_LENGTH);
  reply.set(request.slice(0, NEXUS61X_LIGHTING_HEADER_LENGTH));
  reply.set(payload ?? request.slice(NEXUS61X_LIGHTING_HEADER_LENGTH, NEXUS61X_LIGHTING_FRAME_LENGTH - 1), NEXUS61X_LIGHTING_HEADER_LENGTH);
  reply[NEXUS61X_LIGHTING_FRAME_LENGTH - 1] = status;
  return reply;
}

/** 合法的 `$r` 能力回读 56 字节载荷。 */
function capabilitiesBytes() {
  const p = new Uint8Array(NEXUS61X_LIGHTING_PAYLOAD_LENGTH);
  p[0] = 2; p[1] = 1; p[2] = 0; p[3] = 0; p[4] = 1; p[5] = 0;
  p[6] = 14; p[7] = 6; p[8] = 84; p[9] = 0; p[10] = 14; p[11] = 6; p[12] = 20; p[13] = 1;
  return p;
}

const sampleColors8 = Array.from({ length: 8 }, (_, i) => ({ R: 10 + i, G: 20 + i, B: 30 + i }));
const sampleColors14 = Array.from({ length: 14 }, (_, i) => ({ R: i, G: i + 1, B: i + 2, isCustom: i % 2 === 0 }));

// ─────────────────────────────────────────────────────────────────────────────
// ① 常量与命令编码
// ─────────────────────────────────────────────────────────────────────────────

test('lighting constants match the documented protocol', () => {
  assert.equal(NEXUS61X_LOWER_LAMP_CMD, 0x0a);
  assert.equal(LAMP_RW_READ, 1);
  assert.equal(LAMP_RW_WRITE, 2);
  assert.equal(LAMP_UPPER, LAMP_RW_READ);
  assert.equal(LAMP_LOWER, LAMP_RW_WRITE);
  assert.equal(SUBF_BASE, 0);
  assert.equal(SUBF_PALETTE, 1);
  assert.equal(SUBF_CORRECTION, 2);
  assert.equal(SUBF_SAVED, 3);
  assert.equal(SUBF_DISPLAY, 4);
  assert.equal(SUBF_CAPABILITIES, 5);
  assert.deepEqual(REPLY_STATUS, ['成功', '操作不支持', '区域非法', '子功能非法', '包号非法', '参数值非法']);
  assert.deepEqual(OPEN_INDEX, ['Close', 'OpenDown', 'OpenUp', 'Open']);
  assert.deepEqual(DIRECTION_INDEX, ['Forward', 'Backward']);
  assert.deepEqual(NEXUS61X_LOWER_GRID, { rows: 6, cols: 14, slots: 84, colorsPerPacket: 14, packets: 6 });
});

test('buildLowerLampQuery encodes the 7-byte header and payload byte-for-byte', () => {
  const base = buildLowerLampQuery({ rw: LAMP_RW_WRITE, sub: SUBF_BASE, payload: [1, 2, 3, 4, 5, 6] });
  assert.ok(base instanceof Uint8Array && base.byteLength === NEXUS61X_LIGHTING_FRAME_LENGTH);
  assert.deepEqual([...base.slice(0, 7)], [0x0a, 0x01, 2, 0x06, 0x01, 0, 0]);
  assert.deepEqual([...base.slice(7, 13)], [1, 2, 3, 4, 5, 6]);
  assert.ok([...base.slice(13)].every((b) => b === 0));

  const caps = buildLowerLampQuery({ rw: LAMP_RW_READ, sub: SUBF_CAPABILITIES });
  assert.deepEqual([...caps.slice(0, 7)], [0x0a, 0x01, 1, 0x06, 0x01, 5, 0]);
  assert.ok([...caps.slice(7)].every((b) => b === 0));

  const packet = buildLowerLampQuery({ rw: LAMP_RW_WRITE, sub: SUBF_SAVED, packet: 4, payload: encodeCustomPacket(sampleColors14) });
  assert.deepEqual([...packet.slice(0, 7)], [0x0a, 0x01, 2, 0x06, 0x01, 3, 4]);
  assert.equal(packet[7 + 0], sampleColors14[0].B);
  assert.equal(packet[7 + 1], sampleColors14[0].G);
  assert.equal(packet[7 + 2], sampleColors14[0].R);
  assert.equal(packet[7 + 3], 255);
});

test('buildLowerLampQuery validates rw/sub/packet/payload and forbids writes to read-only subs', () => {
  const cases = [
    [{ lamp: 2, sub: SUBF_BASE }, CODES.INVALID_RW], // never infer write direction from the old lamp argument
    [{ rw: 0, sub: SUBF_BASE }, CODES.INVALID_RW],
    [{ rw: 3, sub: SUBF_BASE }, CODES.INVALID_RW],
    [{ rw: '2', sub: SUBF_BASE }, CODES.INVALID_RW],
    [{ rw: LAMP_RW_READ, sub: SUBF_DISPLAY, packet: '1' }, CODES.INVALID_PACKET],
    [{ rw: LAMP_RW_WRITE, sub: -1 }, CODES.INVALID_SUB],
    [{ rw: LAMP_RW_WRITE, sub: 6 }, CODES.INVALID_SUB],
    [{ rw: LAMP_RW_WRITE, sub: SUBF_DISPLAY }, CODES.UNSUPPORTED_SUB],
    [{ rw: LAMP_RW_WRITE, sub: SUBF_CAPABILITIES }, CODES.UNSUPPORTED_SUB],
    [{ rw: LAMP_RW_WRITE, sub: SUBF_SAVED, packet: 6 }, CODES.INVALID_PACKET],
    [{ rw: LAMP_RW_WRITE, sub: SUBF_SAVED, packet: -1 }, CODES.INVALID_PACKET],
    [{ rw: LAMP_RW_WRITE, sub: SUBF_BASE, packet: 1 }, CODES.INVALID_PACKET],
    [{ rw: LAMP_RW_WRITE, sub: SUBF_BASE, payload: new Array(57).fill(0) }, CODES.INVALID_PAYLOAD],
    [{ rw: LAMP_RW_WRITE, sub: SUBF_BASE, payload: [256] }, CODES.INVALID_PAYLOAD],
    [{ rw: LAMP_RW_WRITE, sub: SUBF_BASE, payload: [1.5] }, CODES.INVALID_PAYLOAD],
  ];
  for (const [options, code] of cases) {
    assert.throws(() => buildLowerLampQuery(options), (err) => {
      assert.ok(err instanceof Nexus61xLightingError, `${code}: expected Nexus61xLightingError`);
      assert.equal(err.code, code);
      return true;
    });
  }
});

test('lower-lamp reads use rw=1 for every sub, including the last display packet', () => {
  for (let sub = 0; sub <= 5; sub += 1) {
    const packet = sub === SUBF_SAVED || sub === SUBF_DISPLAY ? 5 : 0;
    const request = buildLowerLampQuery({ rw: LAMP_RW_READ, sub, packet });
    assert.deepEqual([...request.slice(0, 7)], [10, 1, 1, 6, 1, sub, packet]);
    assert.ok(request.slice(7).every(byte => byte === 0));
  }
});

test('Aura commands use a four-byte header and zero-pad or fill the 64-byte frame', () => {
  for (const [rw, id, payload] of [[1, 5, []], [2, 5, [1]], [2, 0, [0]], [1, 6, []]]) {
    const expected = new Uint8Array(64);
    expected.set([10, 1, rw, id, ...payload]);
    assert.deepEqual(buildAuraCommand({ rw, id, payload }), expected);
  }
  assert.deepEqual(buildAuraCommand({ rw: 2, id: 5, payload: Array(60).fill(255) }).slice(4), new Uint8Array(60).fill(255));
  for (const rw of [0, 3, '1', undefined]) {
    assert.throws(() => buildAuraCommand({ rw, id: 5 }), { code: CODES.INVALID_RW });
  }
  for (const id of [-1, 7, 1.5, '5', undefined]) {
    assert.throws(() => buildAuraCommand({ rw: 1, id }), { code: CODES.INVALID_AURA_ID });
  }
  assert.throws(() => buildAuraCommand({ rw: 2, id: 5, payload: new Uint8Array(61) }), { code: CODES.INVALID_PAYLOAD });
});

test('both encoders reject payloads that would be silently coerced to bytes', () => {
  for (const payload of [[null], ['3'], [-1], [256], [1.5], new Uint16Array([256]), Array(1), '1']) {
    assert.throws(() => buildAuraCommand({ rw: 2, id: 5, payload }), { code: CODES.INVALID_PAYLOAD });
    assert.throws(() => buildLowerLampQuery({ rw: 2, sub: 0, payload }), { code: CODES.INVALID_PAYLOAD });
  }
});

test('Aura replies validate echoed header and accept variable lengths without a trailing status', () => {
  const params = { rw: 2, id: 5 };
  const shortAck = Uint8Array.of(10, 1, 2, 5, 1);
  assert.deepEqual(parseAuraReply(shortAck, params), shortAck);
  const full = buildAuraCommand(params);
  full[63] = 0xff;
  assert.deepEqual(parseAuraReply(full, params), full);
  assert.throws(() => parseAuraReply(null, params), { code: CODES.NO_REPLY });
  assert.throws(() => parseAuraReply(shortAck.slice(0, 4), params), { code: CODES.INVALID_REPLY_LENGTH });
  for (let index = 0; index < 4; index += 1) {
    const bad = shortAck.slice();
    bad[index] ^= 1;
    assert.throws(() => parseAuraReply(bad, params), err => err.code === CODES.REPLY_MISMATCH && err.details.index === index);
  }
});

test('dual-color switch uses byte 4 of the 13-byte id=5 read reply', () => {
  const reply = new Uint8Array(13);
  reply.set([10, 1, 1, 5]);
  for (const value of [0, 1, 2]) {
    reply[4] = value;
    assert.deepEqual(decodeDualColorState(reply), { enabled: value === 1 });
  }
  assert.throws(() => decodeDualColorState(reply.slice(0, 12)), { code: CODES.INVALID_REPLY_LENGTH });
  reply[2] = 2;
  assert.throws(() => decodeDualColorState(reply), { code: CODES.REPLY_MISMATCH });
  reply[2] = 1;
  reply[3] = 4;
  assert.throws(() => decodeDualColorState(reply), { code: CODES.REPLY_MISMATCH });
});

// ─────────────────────────────────────────────────────────────────────────────
// ② 应答解析
// ─────────────────────────────────────────────────────────────────────────────

test('parseLowerLampReply accepts an echoed reply and returns the 56-byte slice', () => {
  const request = buildLowerLampQuery({ rw: LAMP_RW_WRITE, sub: SUBF_BASE, payload: encodeLowerBase({ open: 3, mode: 2, luminance: 80, speed: 50, direction: 1, selectStaticColor: 7 }) });
  const reply = echoReply(request);
  const bytes = parseLowerLampReply(reply, request, 6);
  assert.ok(bytes instanceof Uint8Array && bytes.byteLength === NEXUS61X_LIGHTING_PAYLOAD_LENGTH);
  assert.deepEqual([...bytes.slice(0, 6)], [...request.slice(7, 13)]);
});

test('parseLowerLampReply rejects wrong length, header mismatch, status code and lower payload echo mismatch', () => {
  const request = buildLowerLampQuery({ rw: LAMP_RW_WRITE, sub: SUBF_BASE, payload: [1, 2, 3, 4, 5, 6] });

  assert.throws(() => parseLowerLampReply(new Uint8Array(63), request), (err) => err.code === CODES.INVALID_REPLY_LENGTH);
  assert.throws(() => parseLowerLampReply(new Uint8Array(65), request), (err) => err.code === CODES.INVALID_REPLY_LENGTH);

  const badHeader = echoReply(request);
  badHeader[4] = 0x02;
  assert.throws(() => parseLowerLampReply(badHeader, request, 6), (err) => err.code === CODES.REPLY_MISMATCH && err.details.index === 4);

  for (const status of [1, 2, 3, 4, 5]) {
    const reply = echoReply(request, { status });
    assert.throws(() => parseLowerLampReply(reply, request, 6), (err) => {
      assert.equal(err.code, CODES.STATUS_ERROR);
      assert.equal(err.details.status, status);
      assert.equal(err.details.statusLabel, REPLY_STATUS[status]);
      return true;
    });
  }

  const badEcho = echoReply(request);
  badEcho[9] = 0xff;
  assert.throws(() => parseLowerLampReply(badEcho, request, 6), (err) => err.code === CODES.REPLY_MISMATCH && err.details.payloadIndex === 2);

  // 读取时即使设备载荷与请求不同，也不得将其当写入回显。
  const read = buildLowerLampQuery({ rw: LAMP_RW_READ, sub: SUBF_CAPABILITIES });
  const readReply = echoReply(read);
  readReply[10] = 0xee;
  assert.equal(parseLowerLampReply(readReply, read, 6)[3], 0xee);
  for (const invalid of [-1, 1.5, '6', 57]) {
    assert.throws(() => parseLowerLampReply(echoReply(request), request, invalid), { code: CODES.INVALID_PAYLOAD });
  }
});

test('normalizeNexus61xLightingReply accepts typed arrays and rejects empty replies', () => {
  assert.deepEqual([...normalizeNexus61xLightingReply(new Uint8Array([1, 2]))], [1, 2]);
  assert.deepEqual([...normalizeNexus61xLightingReply([5, 6])], [5, 6]);
  assert.deepEqual([...normalizeNexus61xLightingReply(new DataView(new Uint8Array([7, 8]).buffer))], [7, 8]);
  assert.throws(() => normalizeNexus61xLightingReply(null), (err) => err.code === CODES.NO_REPLY);
  assert.throws(() => normalizeNexus61xLightingReply(new Uint8Array(0)), (err) => err.code === CODES.NO_REPLY);
  assert.throws(() => normalizeNexus61xLightingReply('0a01'), (err) => err.code === CODES.NO_REPLY);
});

// ─────────────────────────────────────────────────────────────────────────────
// ③ 能力探测 `$r`
// ─────────────────────────────────────────────────────────────────────────────

test('parseCapabilities returns the structured dual-color capability object', () => {
  assert.deepEqual(parseCapabilities(capabilitiesBytes()), {
    version: 2,
    dualColorEnabled: true,
    decorateSynced: false,
    musicActive: false,
    initialized: true,
    followingUpper: false,
    rows: 6,
    cols: 14,
    slots: 84,
    colorsPerPacket: 14,
    packets: 6,
    effects: 20,
  });

  const effects21 = capabilitiesBytes();
  effects21[12] = 21;
  assert.equal(parseCapabilities(effects21).effects, 21);
});

test('recorded capability payload reports 21 effects with dual-color currently off', () => {
  const payload = new Uint8Array(56);
  payload.set([2, 0, 1, 0, 0, 1, 14, 6, 84, 0, 14, 6, 21, 1]);
  const request = buildLowerLampQuery({ rw: LAMP_RW_READ, sub: SUBF_CAPABILITIES });
  assert.deepEqual(parseCapabilities(parseLowerLampReply(echoReply(request, { payload }), request)), {
    version: 2, dualColorEnabled: false, decorateSynced: true, musicActive: false,
    initialized: false, followingUpper: true, rows: 6, cols: 14, slots: 84,
    colorsPerPacket: 14, packets: 6, effects: 21,
  });
});

test('parseCapabilities rejects every mismatched field with FIRMWARE_V12_UNSUPPORTED', () => {
  const corrupt = [
    [0, 3, 'version'],
    [1, 2, 'flag[1]'],
    [6, 13, 'cols'],
    [7, 5, 'rows'],
    [8, 83, 'slots'],
    [9, 1, 'reserved9'],
    [10, 13, 'colorsPerPacket'],
    [11, 5, 'packets'],
    [12, 19, 'effects'],
    [13, 0, 'reserved13'],
  ];
  for (const [index, value, field] of corrupt) {
    const bytes = capabilitiesBytes();
    bytes[index] = value;
    assert.throws(() => parseCapabilities(bytes), (err) => {
      assert.ok(err instanceof Nexus61xLightingError);
      assert.equal(err.code, CODES.FIRMWARE_V12_UNSUPPORTED);
      assert.equal(err.details.field, field);
      return true;
    });
  }
  assert.throws(() => parseCapabilities(new Uint8Array(55)), (err) => err.code === CODES.FIRMWARE_V12_UNSUPPORTED);
});

// ─────────────────────────────────────────────────────────────────────────────
// ④ base / palette / correction / custom 编解码
// ─────────────────────────────────────────────────────────────────────────────

test('encodeLowerBase / decodeLowerBase round-trip and validate ranges', () => {
  assert.deepEqual(
    [...encodeLowerBase({ open: 'Open', mode: 2, luminance: 80, speed: 50, direction: 'Backward', selectStaticColor: 7 })],
    [3, 2, 80, 50, 1, 7],
  );
  assert.deepEqual(
    [...encodeLowerBase({ open: 0, mode: 19, luminance: 100, speed: 0, direction: 0, selectStaticColor: 0 })],
    [0, 19, 100, 0, 0, 0],
  );
  // mode=20 是第 21 个灯效，明确指定 20 效固件时上限仍为 19。
  assert.deepEqual([...encodeLowerBase({ mode: 20 })], [0, 20, 0, 0, 0, 0]);
  assert.throws(() => encodeLowerBase({ mode: 20 }, 20), (err) => err.code === CODES.INVALID_BASE);
  assert.throws(() => encodeLowerBase({ mode: 21 }), (err) => err.code === CODES.INVALID_BASE);

  const decoded = decodeLowerBase(encodeLowerBase({ open: 2, mode: 5, luminance: 66, speed: 33, direction: 1, selectStaticColor: 4 }));
  assert.deepEqual(decoded, { open: 2, mode: 5, luminance: 66, speed: 33, direction: 1, selectStaticColor: 4 });

  for (const bad of [
    { open: 4 }, { open: 'boom' }, { luminance: 101 }, { luminance: -1 },
    { speed: 101 }, { direction: 2 }, { direction: 'x' }, { selectStaticColor: 8 },
  ]) {
    assert.throws(() => encodeLowerBase(bad), (err) => err.code === CODES.INVALID_BASE);
  }
  assert.throws(() => encodeLowerBase({}, 0), (err) => err.code === CODES.INVALID_BASE);
  assert.throws(() => decodeLowerBase(new Uint8Array(5)), (err) => err.code === CODES.INVALID_BASE);
});

test('encodePalette / decodePalette encode BGR+255 and round-trip', () => {
  const bytes = encodePalette(sampleColors8);
  assert.equal(bytes.byteLength, 32);
  // 第一色 {R:10,G:20,B:30} → [30,20,10,255]
  assert.deepEqual([...bytes.slice(0, 4)], [30, 20, 10, 255]);
  assert.deepEqual([...bytes.slice(28, 32)], [37, 27, 17, 255], '最后一色 {R:17,G:27,B:37}');
  assert.deepEqual(decodePalette(bytes), sampleColors8);

  assert.throws(() => encodePalette(sampleColors8.slice(0, 7)), (err) => err.code === CODES.INVALID_PALETTE);
  assert.throws(() => encodePalette([{ R: 256, G: 0, B: 0 }, ...sampleColors8.slice(1)]), (err) => err.code === CODES.INVALID_PALETTE);
  assert.throws(() => decodePalette(new Uint8Array(31)), (err) => err.code === CODES.INVALID_PALETTE);
});

test('encodeCorrection / decodeCorrection use RGB order (3 bytes)', () => {
  assert.deepEqual([...encodeCorrection({ R: 12, G: 34, B: 56 })], [12, 34, 56]);
  assert.deepEqual(decodeCorrection(encodeCorrection({ R: 1, G: 2, B: 3 })), { R: 1, G: 2, B: 3 });
  assert.throws(() => encodeCorrection({ R: 300, G: 0, B: 0 }), (err) => err.code === CODES.INVALID_CORRECTION);
  assert.throws(() => decodeCorrection(new Uint8Array(2)), (err) => err.code === CODES.INVALID_CORRECTION);
});

test('encodeCustomPacket / decodeCustomPacket map isCustom to 255/0 and validate the 4th byte', () => {
  const bytes = encodeCustomPacket(sampleColors14);
  assert.equal(bytes.byteLength, 56);
  assert.deepEqual([...bytes.slice(0, 4)], [2, 1, 0, 255], '第 0 项 {R:0,G:1,B:2,isCustom:true} → [2,1,0,255]');
  assert.deepEqual([...bytes.slice(4, 8)], [3, 2, 1, 0], '第 1 项 {R:1,G:2,B:3,isCustom:false} → [3,2,1,0]');
  assert.deepEqual(decodeCustomPacket(bytes), sampleColors14);

  const bad = encodeCustomPacket(sampleColors14);
  bad[7] = 128; // 第 1 项第 4 字节非法
  assert.throws(() => decodeCustomPacket(bad), (err) => err.code === CODES.INVALID_CUSTOM_PACKET && err.details.index === 1);

  assert.throws(() => encodeCustomPacket(sampleColors14.slice(0, 13)), (err) => err.code === CODES.INVALID_CUSTOM_PACKET);
  assert.throws(() => decodeCustomPacket(new Uint8Array(55)), (err) => err.code === CODES.INVALID_CUSTOM_PACKET);
});

test('display packet decodes BGR in slot order and preserves each raw flag', () => {
  const bytes = Uint8Array.from({ length: 56 }, (_, i) => i);
  const colors = decodeDisplayPacket(bytes);
  assert.deepEqual(colors, Array.from({ length: 14 }, (_, i) => ({ R: 4*i+2, G: 4*i+1, B: 4*i, flag: 4*i+3 })));
  assert.throws(() => decodeDisplayPacket(bytes.slice(1)), { code: CODES.INVALID_DISPLAY_PACKET });
});

test('Nexus61xLightingError carries code / step / details', () => {
  const err = new Nexus61xLightingError('boom', { code: CODES.INVALID_BASE, step: 'encode', details: { field: 'mode' } });
  assert.ok(err instanceof Error);
  assert.equal(err.name, 'Nexus61xLightingError');
  assert.equal(err.code, CODES.INVALID_BASE);
  assert.equal(err.step, 'encode');
  assert.deepEqual(err.details, { field: 'mode' });
});

// ─────────────────────────────────────────────────────────────────────────────
// ⑤ 闭环：buildLowerLampQuery + parseLowerLampReply（假 send：回显 + 状态码注入）
// ─────────────────────────────────────────────────────────────────────────────

function createFakeSend() {
  const sent = [];
  const hooks = { status: 0, payload: null, onSend: null };
  const send = async (request) => {
    const copy = Uint8Array.from(request);
    sent.push(copy);
    if (hooks.onSend) await hooks.onSend(copy, sent.length);
    if (copy.byteLength !== NEXUS61X_LIGHTING_FRAME_LENGTH) throw new Error(`frame must be 64 bytes, got ${copy.byteLength}`);
    const reply = new Uint8Array(NEXUS61X_LIGHTING_FRAME_LENGTH);
    reply.set(copy.slice(0, NEXUS61X_LIGHTING_HEADER_LENGTH));
    reply.set(hooks.payload ? hooks.payload(copy) : copy.slice(NEXUS61X_LIGHTING_HEADER_LENGTH, NEXUS61X_LIGHTING_FRAME_LENGTH - 1), NEXUS61X_LIGHTING_HEADER_LENGTH);
    reply[NEXUS61X_LIGHTING_FRAME_LENGTH - 1] = hooks.status;
    return reply;
  };
  return { send, sent, hooks };
}

test('closed loop: a lower-lamp write round-trips through the fake echo transport', async () => {
  const fw = createFakeSend();
  const payload = encodeLowerBase({ open: 3, mode: 2, luminance: 80, speed: 50, direction: 1, selectStaticColor: 7 });
  const request = buildLowerLampQuery({ rw: LAMP_RW_WRITE, sub: SUBF_BASE, payload });

  const reply = await fw.send(request);
  const bytes = parseLowerLampReply(reply, request, payload.length);
  assert.equal(fw.sent.length, 1);
  assert.deepEqual(decodeLowerBase(bytes.slice(0, 6)), { open: 3, mode: 2, luminance: 80, speed: 50, direction: 1, selectStaticColor: 7 });
});

test('closed loop: a status-code injection surfaces as STATUS_ERROR through the transport', async () => {
  const fw = createFakeSend();
  fw.hooks.status = 5;
  const payload = encodeCorrection({ R: 1, G: 2, B: 3 });
  const request = buildLowerLampQuery({ rw: LAMP_RW_WRITE, sub: SUBF_CORRECTION, payload });
  const reply = await fw.send(request);
  assert.throws(() => parseLowerLampReply(reply, request, payload.length), (err) => {
    assert.equal(err.code, CODES.STATUS_ERROR);
    assert.equal(err.details.status, 5);
    assert.equal(err.details.statusLabel, '参数值非法');
    return true;
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ⑥ 端到端：真正的 keyboardService.js（Vite SSR + 假 SDK）—— 新增读/写方法与只读拦截
// ─────────────────────────────────────────────────────────────────────────────

const SOURCE_ROOT = fileURLToPath(new URL('..', import.meta.url));
const STUB_SOURCES = {
  '@sparklinkplayjoy/sdk-keyboard-v2': 'export default class KeyboardSDK { on() {} async getDevices() { return []; } async closeDevice() {} }',
  jszip: 'export default class JSZip {}',
};
const stubPlugin = {
  name: 'nexus61x-lighting-test-stubs',
  enforce: 'pre',
  resolveId(source) {
    if (Object.hasOwn(STUB_SOURCES, source)) return `\0stub:${source}`;
    return null;
  },
  load(id) {
    if (id.startsWith('\0stub:')) return STUB_SOURCES[id.slice('\0stub:'.length)];
    return null;
  },
};

let viteServerPromise = null;
async function getViteServer(t) {
  if (!viteServerPromise) {
    viteServerPromise = (async () => {
      const vite = await import('vite');
      return vite.createServer({
        root: SOURCE_ROOT,
        configFile: false,
        logLevel: 'error',
        server: { middlewareMode: true, hmr: false, ws: false, watch: null },
        appType: 'custom',
        optimizeDeps: { noDiscovery: true },
        css: { postcss: { plugins: [] } },
        ssr: { noExternal: Object.keys(STUB_SOURCES) },
        plugins: [stubPlugin],
      });
    })().catch((err) => {
      viteServerPromise = null;
      throw err;
    });
  }
  return viteServerPromise.catch((err) => {
    t.skip(`Vite SSR unavailable in this environment: ${err?.message ?? err}`);
    return null;
  });
}

after(async () => {
  const server = await viteServerPromise?.catch(() => null);
  viteServerPromise = null;
  await server?.close();
});

function readPayloadFor(request) {
  const sub = request[5];
  const p = new Uint8Array(NEXUS61X_LIGHTING_PAYLOAD_LENGTH);
  if (sub === SUBF_CAPABILITIES) {
    p.set(capabilitiesBytes());
  } else if (sub === SUBF_BASE) {
    p.set([3, 2, 80, 50, 1, 7]);
  } else if (sub === SUBF_PALETTE) {
    for (let i = 0; i < 8; i += 1) p.set([30 + i, 20 + i, 10 + i, 255], i * 4);
  } else if (sub === SUBF_CORRECTION) {
    p.set([12, 34, 56]);
  } else if (sub === SUBF_SAVED) {
    for (let i = 0; i < 14; i += 1) p.set([i + 2, i + 1, i, i % 2 === 0 ? 255 : 0], i * 4);
  }
  return p;
}

/** 假 SDK：挂在 keyboardService.sdk 上；sendCustomProtocol 回显（写）或返回读载荷。 */
function createFakeSdk() {
  const sent = [];
  const hooks = { status: 0, payload: null };
  const sdk = {
    async sendCustomProtocol(data, parseResult, timeout) {
      const request = Uint8Array.from(data);
      sent.push(request);
      if (request.byteLength !== NEXUS61X_LIGHTING_FRAME_LENGTH) throw new Error(`frame must be 64 bytes, got ${request.byteLength}`);
      const reply = new Uint8Array(NEXUS61X_LIGHTING_FRAME_LENGTH);
      reply.set(request.slice(0, NEXUS61X_LIGHTING_HEADER_LENGTH));
      reply.set(hooks.payload ? hooks.payload(request) : request.slice(NEXUS61X_LIGHTING_HEADER_LENGTH, NEXUS61X_LIGHTING_FRAME_LENGTH - 1), NEXUS61X_LIGHTING_HEADER_LENGTH);
      reply[NEXUS61X_LIGHTING_FRAME_LENGTH - 1] = hooks.status;
      return reply;
    },
    async getDoubleLighting() { return { doubleLighting: 1 }; },
    async getLightingArea() { return { total: 1, areas: [{ index: 0, count: 84, rows: 6, cols: 14 }] }; },
    async setLightingCustom(params) { return [Promise.resolve(params)]; },
    async setLightingDirectDrive(params, dims) { return dims ?? { rows: 6, cols: 14 }; },
  };
  return { sdk, sent, hooks };
}

test('service: read methods return decoded data via a fake SDK', async (t) => {
  const server = await getViteServer(t);
  if (!server) return;
  const { keyboardService } = await server.ssrLoadModule('/src/services/keyboardService.js');
  const fake = createFakeSdk();
  fake.hooks.payload = readPayloadFor;
  keyboardService.sdk = fake.sdk;
  keyboardService.connected = true;
  keyboardService.readOnly = true; // 读方法不受只读拦截
  try {
    const caps = await keyboardService.getNexus61xLightingCapabilities();
    assert.deepEqual(caps, {
      version: 2, dualColorEnabled: true, decorateSynced: false, musicActive: false,
      initialized: true, followingUpper: false, rows: 6, cols: 14, slots: 84,
      colorsPerPacket: 14, packets: 6, effects: 20,
    });

    assert.deepEqual(await keyboardService.getLowerLightingBase(), { open: 3, mode: 2, luminance: 80, speed: 50, direction: 1, selectStaticColor: 7 });
    assert.deepEqual(await keyboardService.getLowerLightingPalette(), Array.from({ length: 8 }, (_, i) => ({ R: 10 + i, G: 20 + i, B: 30 + i })));
    assert.deepEqual(await keyboardService.getLowerLightingCorrection(), { R: 12, G: 34, B: 56 });
    assert.deepEqual(await keyboardService.getLowerLightingSaved(0), Array.from({ length: 14 }, (_, i) => ({ R: i, G: i + 1, B: i + 2, isCustom: i % 2 === 0 })));

    // 非法包号（sub=3 packet 越界）→ buildLowerLampQuery 抛错被读方法吞掉，返回 null
    assert.equal(await keyboardService.getLowerLightingSaved(6), null);
  } finally {
    await keyboardService.closeDevice();
  }
});

test('service: write methods send the correct bytes and return structured results (not read-only)', async (t) => {
  const server = await getViteServer(t);
  if (!server) return;
  const { keyboardService } = await server.ssrLoadModule('/src/services/keyboardService.js');
  const fake = createFakeSdk();
  keyboardService.sdk = fake.sdk;
  keyboardService.connected = true;
  keyboardService.readOnly = false;
  try {
    const base = await keyboardService.setLowerLightingBase({ open: 3, mode: 2, luminance: 80, speed: 50, direction: 1, selectStaticColor: 7 });
    assert.equal(base.ok, true);
    assert.deepEqual(base.base, { open: 3, mode: 2, luminance: 80, speed: 50, direction: 1, selectStaticColor: 7 });
    assert.deepEqual([...fake.sent[0].slice(0, 7)], [0x0a, 0x01, 2, 0x06, 0x01, 0, 0]);

    const palette = await keyboardService.setLowerLightingPalette(sampleColors8);
    assert.equal(palette.ok, true);
    assert.deepEqual(palette.palette, sampleColors8);
    assert.deepEqual([...fake.sent[1].slice(0, 7)], [0x0a, 0x01, 2, 0x06, 0x01, 1, 0]);

    const correction = await keyboardService.setLowerLightingCorrection({ R: 12, G: 34, B: 56 });
    assert.equal(correction.ok, true);
    assert.deepEqual(correction.correction, { R: 12, G: 34, B: 56 });
    assert.deepEqual([...fake.sent[2].slice(0, 7)], [0x0a, 0x01, 2, 0x06, 0x01, 2, 0]);

    const custom = await keyboardService.setLowerLightingCustomPacket(3, sampleColors14);
    assert.equal(custom.ok, true);
    assert.deepEqual(custom.colors, sampleColors14);
    assert.equal(custom.packet, 3);
    assert.deepEqual([...fake.sent[3].slice(0, 7)], [0x0a, 0x01, 2, 0x06, 0x01, 3, 3]);
  } finally {
    await keyboardService.closeDevice();
  }
});

test('service: write methods are blocked in read-only mode with zero SDK sends', async (t) => {
  const server = await getViteServer(t);
  if (!server) return;
  const { keyboardService } = await server.ssrLoadModule('/src/services/keyboardService.js');
  const fake = createFakeSdk();
  keyboardService.sdk = fake.sdk;
  keyboardService.connected = true;
  keyboardService.readOnly = true;
  try {
    assert.equal(await keyboardService.setLowerLightingBase({ open: 0, mode: 0 }), false);
    assert.equal(await keyboardService.setLowerLightingPalette(sampleColors8), false);
    assert.equal(await keyboardService.setLowerLightingCorrection({ R: 0, G: 0, B: 0 }), false);
    assert.equal(await keyboardService.setLowerLightingCustomPacket(0, sampleColors14), false);
    assert.equal(await keyboardService.setNexus61xUpperCustomLighting([[]]), false);
    assert.equal(await keyboardService.setNexus61xLowerCustomLightingDirectDrive([[]], { rows: 6, cols: 14 }), false);
    assert.equal(fake.sent.length, 0, '只读模式下不得发送任何下灯写入');
  } finally {
    await keyboardService.closeDevice();
  }
});

test('service: a status-code error from the device surfaces as Nexus61xLightingError (not read-only)', async (t) => {
  const server = await getViteServer(t);
  if (!server) return;
  const { keyboardService } = await server.ssrLoadModule('/src/services/keyboardService.js');
  const fake = createFakeSdk();
  fake.hooks.status = 3;
  keyboardService.sdk = fake.sdk;
  keyboardService.connected = true;
  keyboardService.readOnly = false;
  try {
    await assert.rejects(
      () => keyboardService.setLowerLightingBase({ open: 1, mode: 0, luminance: 50, speed: 50, direction: 0, selectStaticColor: 0 }),
      // 跨 Vite 模块边界时类是两份，不能用 instanceof；用稳定的 name/code 断言
      (err) => err?.name === 'Nexus61xLightingError' && err.code === CODES.STATUS_ERROR && err.details.status === 3,
    );
  } finally {
    await keyboardService.closeDevice();
  }
});

test('service: per-key custom wrappers call the public SDK methods (upper goes through the 6×21 address space)', async (t) => {
  const server = await getViteServer(t);
  if (!server) return;
  const { keyboardService } = await server.ssrLoadModule('/src/services/keyboardService.js');
  const fake = createFakeSdk();
  const customCalls = [];
  const directCalls = [];
  fake.sdk.setLightingCustom = async (params) => { customCalls.push(params); return [Promise.resolve(params)]; };
  fake.sdk.setLightingDirectDrive = async (params, dims) => { directCalls.push([params, dims]); return dims; };
  keyboardService.sdk = fake.sdk;
  keyboardService.connected = true;
  keyboardService.readOnly = false;
  try {
    const data = Array.from({ length: 6 }, () => Array.from({ length: 14 }, () => ({ R: 0, G: 0, B: 0, isCustom: false })));
    assert.equal(await keyboardService.setNexus61xUpperCustomLighting(data), true);
    assert.equal(await keyboardService.setNexus61xLowerCustomLightingDirectDrive(data, { rows: 6, cols: 14 }), true);
    // 上灯：逻辑 6×14 先放进设备的 6×21 灯位地址空间（地址 = 行×21+列），再交给 SDK
    const blank = { R: 0, G: 0, B: 0, isCustom: false };
    assert.deepEqual(customCalls[0].area, 'Keyboard');
    assert.deepEqual(customCalls[0].protocol, 'Custom');
    assert.deepEqual(customCalls[0].data, Array.from({ length: 6 }, (_, r) => [...data[r], ...Array(7).fill(blank)]));
    assert.deepEqual(directCalls[0], [{ area: 'Keyboard', protocol: 'DirectDrive', data }, { rows: 6, cols: 14 }]);
  } finally {
    await keyboardService.closeDevice();
  }
});

test('every new write method is classified in readOnlyGuard.WRITE_METHOD_NAMES', () => {
  for (const name of [
    'setLowerLightingBase',
    'setLowerLightingPalette',
    'setLowerLightingCorrection',
    'setLowerLightingCustomPacket',
    'setNexus61xUpperCustomLighting',
    'setNexus61xLowerCustomLightingDirectDrive',
  ]) {
    assert.ok(WRITE_METHOD_NAMES.includes(name), `${name} 必须在写方法清单里（否则 tests/readOnly-guard.test.mjs 的静态交叉校验会红）`);
  }
});
