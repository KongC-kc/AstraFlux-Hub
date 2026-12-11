import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NEXUS61X_DEVICE,
  assertNexus61XSocdV2Reply,
  buildNexus61XSocdV2ReadRequest,
  buildNexus61XSocdV2WriteRecords,
  decodeNexus61XSocdV2Record,
  isNexus61XDevice,
  supportsNexus61XSocdV2,
} from '../src/constants/nexus61x.mjs';

import { NEXUS61X_FALLBACK_COLS } from '../src/constants/nexus61xLayout.mjs';

const nexus61x = { vendorId: 0x1ca6, productId: 0x6a07 };

test('61X fallback columns match every measured matrix slot on firmware 0.0.8.0', () => {
  const fullRow = Array.from({ length: 14 }, (_, col) => col);
  assert.deepEqual(NEXUS61X_FALLBACK_COLS, [
    fullRow, fullRow,
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 13],
    [0, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 13],
    [0, 1, 2, 6, 10, 11, 12, 13],
  ]);
});
const keys = [
  { id: 'KeyW', row: 1, col: 5, keycode: 0x1a },
  { id: 'KeyA', row: 3, col: 1, keycode: 0x04 },
  { id: 'KeyD', row: 3, col: 4, keycode: 0x07 },
];

test('identifies the exact 61X VID/PID and exact normalized model aliases', () => {
  assert.equal(isNexus61XDevice(nexus61x), true);
  assert.equal(isNexus61XDevice({ vendorId: 7334, productId: 27141, productName: 'Nexus 61 Aura' }), false);
  assert.equal(isNexus61XDevice({ productName: ' NÉXUS 61X ' }), false);
  assert.equal(isNexus61XDevice({ model: 'Nexus_61-X' }), true);
});

test('enables the vendor SOCD V2 gate only for Nexus 61X firmware >= 0.0.6.0', () => {
  assert.equal(supportsNexus61XSocdV2(nexus61x, '0.0.5.9'), false);
  assert.equal(supportsNexus61XSocdV2(nexus61x, 'v0.0.6.0'), true);
  assert.equal(supportsNexus61XSocdV2(nexus61x, '0.1.0.0'), true);
  assert.equal(supportsNexus61XSocdV2({ vendorId: 7334, productId: 27141 }, '1.0.0.0'), false);
  assert.equal(supportsNexus61XSocdV2(nexus61x, 'unknown'), false);
});

test('encodes the three SOCD V2 write records and behavior modes', () => {
  for (const behavior of ['last-input', 'first-priority', 'second-priority', 'neutral']) {
    const packets = buildNexus61XSocdV2WriteRecords({ sourceKeys: keys, behavior, delay: 0x1234 });
    assert.equal(packets.length, 3);
    assert.ok(packets.every((packet) => packet instanceof Uint8Array && packet.byteLength === 64));
    assert.ok(packets.every((packet) => packet[0] === 0x06 && packet[1] === 0x02 && packet[4] === 0x0a));
    assert.ok(packets.every((packet) => new DataView(packet.buffer).getUint16(15, true) === 0x1234));
    const mode = { 'last-input': 0, 'first-priority': 1, 'second-priority': 2, neutral: 3 }[behavior];
    assert.ok(packets.every((packet) => [1, 2].includes(packet[17]) || packet[17] === mode));
  }
  const packets = buildNexus61XSocdV2WriteRecords({ sourceKeys: keys, behavior: 'first-priority', delay: 0 });
  assert.equal(packets[0][17], 1);
  assert.equal(packets[1][17], 2);
  assert.equal(packets[2][17], 2);
});

test('rejects invalid or duplicate coordinates before HID I/O', () => {
  assert.throws(() => buildNexus61XSocdV2WriteRecords({ sourceKeys: keys.slice(0, 2), behavior: 'neutral', delay: 0 }), /exactly three/);
  assert.throws(() => buildNexus61XSocdV2WriteRecords({ sourceKeys: [keys[0], keys[1], { ...keys[2], col: keys[1].col, row: keys[1].row }], behavior: 'neutral', delay: 0 }), /distinct/);
  assert.throws(() => buildNexus61XSocdV2WriteRecords({ sourceKeys: keys, behavior: 'unknown', delay: 0 }), /behavior/);
  assert.throws(() => buildNexus61XSocdV2WriteRecords({ sourceKeys: keys, behavior: 'neutral', delay: 0x10000 }), /delay/);
});

test('builds a read request and strictly checks/decodes the 64-byte device response', () => {
  const request = buildNexus61XSocdV2ReadRequest({ row: 3, col: 4 });
  assert.equal(request.length, 64);
  assert.deepEqual([...request.slice(0, 4)], [6, 1, 3, 4]);
  const response = new Uint8Array(64);
  response.set([6, 1, 3, 4, 10, 1, 5, 3, 1]);
  const view = new DataView(response.buffer);
  view.setUint16(9, 0x07, true);
  view.setUint16(11, 0x1a, true);
  view.setUint16(13, 0x04, true);
  view.setUint16(15, 17, true);
  response[17] = 3;
  assert.equal(decodeNexus61XSocdV2Record(response, { row: 3, col: 4 }).delay, 17);
  assert.throws(() => assertNexus61XSocdV2Reply(response, [6, 2]), /mismatch/);
});

test('exposes only the single official PID, not the generic Nexus family candidate set', () => {
  assert.deepEqual(NEXUS61X_DEVICE, {
    vendorId: 0x1ca6,
    productId: 0x6a07,
    usagePage: 0xffb0,
    usage: 0x01,
    model: 'Nexus61X',
    displayName: 'Nexus 61X',
  });
});
