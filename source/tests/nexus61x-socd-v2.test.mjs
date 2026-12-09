import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NEXUS61X_SOCD_V2_ERROR_CODES,
  Nexus61xSocdV2Error,
  compareNexus61XSocdV2Record,
  createNexus61XSocdV2Client,
  normalizeNexus61xSocdV2Reply,
  resolveNexus61xHidKeyCode,
  sameNexus61xSocdV2KeySet,
} from '../src/services/nexus61xSocdV2.mjs';
import {
  NEXUS61X_SOCD_V2_BEHAVIORS,
  buildNexus61XSocdV2ClearRequest,
  buildNexus61XSocdV2WriteRecords,
  nexus61xSocdV2BehaviorFromMode,
} from '../src/constants/nexus61x.mjs';

const nexus61x = { vendorId: 0x1ca6, productId: 0x6a07, productName: 'Nexus61X' };
const keys = [
  { id: 'KeyW', row: 2, col: 2, keycode: 0x1a },
  { id: 'KeyA', row: 3, col: 1, keycode: 0x04 },
  { id: 'KeyD', row: 3, col: 4, keycode: 0x07 },
];
const binding = { sourceKeys: keys, behavior: 'last-input', delay: 0x1234 };

/**
 * Fake 61X firmware: stores the first 18 bytes of every write record per
 * (row,col), echoes the official reply prefixes, and lets a test rewrite or
 * corrupt any reply before it is handed back to the client.
 */
function createFakeFirmware({ device = nexus61x, appVersion = '0.0.6.0' } = {}) {
  const store = new Map();
  const sent = [];
  const hooks = { reply: null, onSend: null };
  const send = async (packet) => {
    const copy = Uint8Array.from(packet);
    sent.push(copy);
    if (hooks.onSend) await hooks.onSend(copy, sent.length);
    if (copy.byteLength !== 64) throw new Error(`fake firmware: packet must be 64 bytes, got ${copy.byteLength}`);
    if (copy[0] !== 0x06) throw new Error(`fake firmware: unexpected command 0x${copy[0].toString(16)}`);
    const reply = new Uint8Array(64);
    const coord = `${copy[2]}:${copy[3]}`;
    if (copy[1] === 0x02 && copy[4] === 0x0a) {
      reply.set(copy.slice(0, 18));
      store.set(coord, copy.slice(0, 18));
    } else if (copy[1] === 0x02 && copy[4] === 0x00) {
      reply.set(copy.slice(0, 5));
      store.delete(coord);
    } else if (copy[1] === 0x01) {
      reply.set(copy.slice(0, 4));
      const record = store.get(coord);
      if (record) reply.set(record.slice(4, 18), 4);
    } else {
      throw new Error('fake firmware: unexpected packet shape');
    }
    return hooks.reply ? hooks.reply(copy, reply) : reply;
  };
  const deps = { send, getDevice: () => device, getAppVersion: () => appVersion };
  return { deps, send, sent, store, hooks };
}

const summarize = (sent) => sent.map((packet) => `${packet[1] === 0x02 ? (packet[4] === 0x0a ? 'W' : 'C') : 'R'}(${packet[2]},${packet[3]})`).join(' ');

test('successful write sends exactly 3 records + 3 commit checks and never a parameter save', async () => {
  const fw = createFakeFirmware();
  const client = createNexus61XSocdV2Client({ ...fw.deps, assertWritable: () => {} });

  const result = await client.write(binding);

  assert.equal(result.ok, true);
  assert.equal(result.readback, null);
  assert.equal(fw.sent.length, 6, summarize(fw.sent));
  assert.equal(summarize(fw.sent), 'W(2,2) W(3,1) W(3,4) R(2,2) R(3,1) R(3,4)');

  const records = buildNexus61XSocdV2WriteRecords(binding);
  fw.sent.slice(0, 3).forEach((packet, index) => {
    assert.ok(packet instanceof Uint8Array && packet.byteLength === 64);
    assert.deepEqual([...packet], [...records[index]], `write record ${index} must match the encoder byte-for-byte`);
  });
  fw.sent.slice(3).forEach((packet, index) => {
    assert.deepEqual([...packet.slice(0, 4)], [0x06, 0x01, keys[index].row, keys[index].col]);
    assert.ok([...packet.slice(4)].every((byte) => byte === 0), 'commit request carries only the 4-byte header');
  });
  // Only SOCD V2 custom-protocol packets (command 0x06) ever reach the transport:
  // no GFSParamSave / paramSave / saveHigherKey is issued anywhere.
  assert.ok(fw.sent.every((packet) => packet[0] === 0x06 && [0x01, 0x02].includes(packet[1])));
  assert.equal(typeof client.paramSave, 'undefined');
  assert.equal(typeof client.saveHigherKey, 'undefined');
  assert.deepEqual([...fw.store.keys()].sort(), ['2:2', '3:1', '3:4']);
});

test('write with readback re-reads all three keys and reports a consistent device state', async () => {
  const fw = createFakeFirmware();
  const client = createNexus61XSocdV2Client(fw.deps);

  const result = await client.write({ sourceKeys: keys, behavior: 'second-priority', delay: 20 }, { readback: true });

  assert.equal(fw.sent.length, 9, summarize(fw.sent));
  assert.equal(summarize(fw.sent.slice(6)), 'R(2,2) R(3,1) R(3,4)');
  assert.equal(result.readback.ok, true);
  assert.deepEqual(result.readback.mismatches, []);
  assert.equal(result.readback.readings[0].delay, 20);
  assert.equal(result.readback.readings[1].mode, 1, 'second key of the list carries the priority flag');
});

test('firmware gate: unsupported, unknown or missing appVersion ⇒ zero sends with a reason', async () => {
  for (const [appVersion, expected, reason] of [
    ['0.0.5.9', /does not support SOCD V2/, 'FIRMWARE_UNSUPPORTED'],
    ['unknown', /not a recognizable/, 'FIRMWARE_UNKNOWN'],
    [null, /not read from the device/, 'FIRMWARE_UNKNOWN'],
    ['', /not read from the device/, 'FIRMWARE_UNKNOWN'],
  ]) {
    const fw = createFakeFirmware({ appVersion });
    const client = createNexus61XSocdV2Client(fw.deps);
    await assert.rejects(client.write(binding), (err) => {
      assert.ok(err instanceof Nexus61xSocdV2Error);
      assert.equal(err.code, NEXUS61X_SOCD_V2_ERROR_CODES.FIRMWARE_UNSUPPORTED);
      assert.equal(err.step, 'gate');
      assert.match(err.message, expected);
      return true;
    });
    assert.equal(fw.sent.length, 0, `appVersion ${JSON.stringify(appVersion)} must not send anything`);
    assert.equal(client.getGateState().ok, false);
    assert.equal(client.getGateState().reason, reason);
    assert.equal(client.getGateState().appVersion, appVersion || null);
  }
  for (const appVersion of ['0.0.6.0', 'v0.0.6.0', '0.1.0.0', '1.0.0.0']) {
    assert.equal(createNexus61XSocdV2Client({ ...createFakeFirmware({ appVersion }).deps }).getGateState().ok, true, appVersion);
  }
});

test('identity gate: non-61X devices and missing devices are refused before any send', async () => {
  const aura = createFakeFirmware({ device: { vendorId: 7334, productId: 27141, productName: 'Nexus 61 Aura' } });
  await assert.rejects(createNexus61XSocdV2Client(aura.deps).write(binding), (err) => err.code === 'NOT_NEXUS61X' && err.step === 'gate');
  assert.equal(aura.sent.length, 0);
  await assert.rejects(createNexus61XSocdV2Client(aura.deps).clearGroup(keys), (err) => err.code === 'NOT_NEXUS61X');
  assert.equal(aura.sent.length, 0);

  const none = createFakeFirmware();
  const disconnected = createNexus61XSocdV2Client({ ...none.deps, getDevice: () => null });
  await assert.rejects(disconnected.write(binding), (err) => err.code === 'NO_DEVICE' && err.step === 'gate');
  await assert.rejects(disconnected.read(keys[0]), (err) => err.code === 'NO_DEVICE' && err.step === 'gate' && err.details.operation === 'read');
  assert.equal(none.sent.length, 0);
  assert.deepEqual(disconnected.getGateState(), {
    ok: false, reason: 'NO_DEVICE', device: null, appVersion: null, isNexus61x: false, identityOk: false, firmwareOk: false,
  });
});

test('invalid bindings are rejected before the gate and before any send', async () => {
  const fw = createFakeFirmware();
  const client = createNexus61XSocdV2Client(fw.deps);
  for (const bad of [
    { sourceKeys: keys.slice(0, 2), behavior: 'neutral', delay: 0 },
    { sourceKeys: [keys[0], keys[1], { ...keys[2], row: keys[1].row, col: keys[1].col }], behavior: 'neutral', delay: 0 },
    { sourceKeys: keys, behavior: 'unknown', delay: 0 },
    { sourceKeys: keys, behavior: 'neutral', delay: 0x10000 },
  ]) {
    await assert.rejects(client.write(bad), (err) => err instanceof Nexus61xSocdV2Error && err.code === 'INVALID_BINDING' && err.step === 'validate');
  }
  await assert.rejects(client.read({ id: 'X', row: 300, col: 1 }), (err) => err.code === 'INVALID_KEY' && fw.sent.length === 0);
  assert.equal(fw.sent.length, 0);
});

test('read-only mode (assertWritable throws) ⇒ zero sends for write/clear, reads still work', async () => {
  const fw = createFakeFirmware();
  let checks = 0;
  const client = createNexus61XSocdV2Client({ ...fw.deps, assertWritable: () => { checks += 1; throw new Error('read-only mode: write refused'); } });

  await assert.rejects(client.write(binding), (err) => {
    assert.equal(err.code, NEXUS61X_SOCD_V2_ERROR_CODES.READ_ONLY);
    assert.equal(err.step, 'write');
    assert.match(err.message, /read-only mode/);
    return true;
  });
  await assert.rejects(client.clear(keys[0]), (err) => err.code === 'READ_ONLY' && err.step === 'clear');
  await assert.rejects(client.clearGroup(keys), (err) => err.code === 'READ_ONLY' && err.step === 'clear');
  assert.equal(fw.sent.length, 0, 'read-only must block every packet');
  assert.equal(checks, 3);

  assert.equal(await client.read(keys[0]), null, 'reads are not gated by read-only');
  assert.equal(checks, 3, 'read must not call assertWritable');
  assert.equal(fw.sent.length, 1);
  await client.verify(binding);
  assert.equal(checks, 3, 'verify (read-back) must not call assertWritable');
});

test('read returns null when byte[4] !== 0x0A (key is not a SOCD V2 key)', async () => {
  const fw = createFakeFirmware();
  const client = createNexus61XSocdV2Client(fw.deps);
  assert.equal(await client.read(keys[1]), null);
  assert.deepEqual([...fw.sent[0].slice(0, 4)], [0x06, 0x01, 3, 1]);
  assert.equal(fw.sent[0].byteLength, 64);
});

test('read decodes the three keys, mode, behavior and delay and resolves related key ids', async () => {
  const fw = createFakeFirmware();
  const byCoords = { '2:2': 'KeyW', '3:1': 'KeyA', '3:4': 'KeyD' };
  const client = createNexus61XSocdV2Client({ ...fw.deps, resolveKeyId: (row, col) => byCoords[`${row}:${col}`] ?? null });
  await client.write({ sourceKeys: keys, behavior: 'first-priority', delay: 0x1234 });

  const group = await client.read(keys[1]);
  assert.deepEqual(group.keys, [
    { id: 'KeyA', row: 3, col: 1, keycode: 0x04 },
    { id: 'KeyW', row: 2, col: 2, keycode: 0x1a },
    { id: 'KeyD', row: 3, col: 4, keycode: 0x07 },
  ]);
  assert.equal(group.mode, 2);
  assert.equal(group.behavior, 'second-priority');
  assert.equal(group.priorityIndex, 1);
  assert.equal(group.delay, 0x1234);
  const own = await client.read(keys[0]);
  assert.equal(own.mode, 1);
  assert.equal(own.behavior, 'first-priority');
  assert.equal(own.priorityIndex, 0);

  // Without a resolver the related keys get a stable synthetic id.
  const raw = await createNexus61XSocdV2Client(fw.deps).read(keys[1]);
  assert.equal(raw.keys[1].id, 'R2C2');
  // Re-encoding a decoded group reproduces the device's records byte-for-byte (first 18 bytes are stored).
  const replay = buildNexus61XSocdV2WriteRecords({ sourceKeys: raw.keys, behavior: raw.behavior, delay: raw.delay })[0];
  assert.deepEqual([...replay.slice(0, 18)], [...fw.store.get('3:1')]);
});

test('short reply on the first write ⇒ error names the step, then exactly 3 rollback clears', async () => {
  const fw = createFakeFirmware();
  fw.hooks.reply = (packet, reply) => (packet[1] === 0x02 && packet[4] === 0x0a ? reply.slice(0, 32) : reply);
  const client = createNexus61XSocdV2Client(fw.deps);

  await assert.rejects(client.write(binding), (err) => {
    assert.ok(err instanceof Nexus61xSocdV2Error);
    assert.equal(err.code, 'WRITE_FAILED');
    assert.equal(err.step, 'write');
    assert.match(err.message, /step "write" for key KeyW/);
    assert.equal(err.details.failedStep, 'write');
    assert.equal(err.details.underlyingCode, 'REPLY_MISMATCH');
    assert.equal(err.details.key.id, 'KeyW');
    assert.equal(err.cause.details.byteLength, 32);
    assert.equal(err.details.rollback.cleared.length, 3);
    assert.ok(err.details.rollback.cleared.every((item) => item.ok));
    assert.equal(err.details.rollback.restore, null);
    return true;
  });
  assert.equal(summarize(fw.sent), 'W(2,2) C(2,2) C(3,1) C(3,4)');
  fw.sent.slice(1).forEach((packet) => {
    assert.equal(packet.byteLength, 64);
    assert.deepEqual([...packet.slice(0, 5)], [0x06, 0x02, packet[2], packet[3], 0x00]);
  });
  assert.equal(fw.store.size, 0, 'rollback clears the keys');
});

test('commit check mismatch (reply byte[17] differs) ⇒ 3 writes + 3 commits, then 3 clears', async () => {
  const fw = createFakeFirmware();
  fw.hooks.reply = (packet, reply) => {
    if (packet[1] === 0x01 && packet[2] === 3 && packet[3] === 4) reply[17] = (reply[17] + 1) & 0xff;
    return reply;
  };
  const client = createNexus61XSocdV2Client(fw.deps);

  await assert.rejects(client.write(binding), (err) => {
    assert.equal(err.code, 'WRITE_FAILED');
    assert.equal(err.step, 'commit');
    assert.match(err.message, /step "commit" for key KeyD/);
    assert.equal(err.details.underlyingCode, 'REPLY_MISMATCH');
    assert.deepEqual(err.cause.details.expected.slice(15, 18), [0x34, 0x12, 0x00], 'delay 0x1234 (u16le) + mode 0');
    assert.deepEqual(err.cause.details.actual.slice(15, 18), [0x34, 0x12, 0x01], 'device reported mode 1 instead');
    assert.equal(err.cause.details.actual[17], 1);
    assert.equal(err.cause.details.expected[17], 0);
    return true;
  });
  assert.equal(summarize(fw.sent), 'W(2,2) W(3,1) W(3,4) R(2,2) R(3,1) R(3,4) C(2,2) C(3,1) C(3,4)');
});

test('timeout (null reply) and transport exceptions become typed errors and still roll back', async () => {
  const timeout = createFakeFirmware();
  timeout.hooks.reply = (packet, reply) => (packet[1] === 0x02 && packet[2] === 3 && packet[3] === 1 ? null : reply);
  await assert.rejects(createNexus61XSocdV2Client(timeout.deps).write(binding), (err) => {
    assert.equal(err.step, 'write');
    assert.equal(err.details.underlyingCode, 'NO_REPLY');
    assert.match(err.cause.message, /empty/);
    return true;
  });
  assert.equal(summarize(timeout.sent), 'W(2,2) W(3,1) C(2,2) C(3,1) C(3,4)');

  const broken = createFakeFirmware();
  broken.hooks.onSend = (packet, count) => { if (count === 5) throw new Error('device detached'); };
  await assert.rejects(createNexus61XSocdV2Client(broken.deps).write(binding), (err) => {
    assert.equal(err.step, 'commit');
    assert.equal(err.details.underlyingCode, 'TRANSPORT');
    assert.match(err.cause.message, /device detached/);
    return true;
  });
  // The 5th packet was handed to the transport (which threw), so it is recorded too.
  assert.equal(summarize(broken.sent), 'W(2,2) W(3,1) W(3,4) R(2,2) R(3,1) C(2,2) C(3,1) C(3,4)');
});

/** Make the fake drop exactly the next read of (row,col) so the replay can succeed afterwards. */
function dropNextRead(fw, row, col) {
  let armed = true;
  fw.hooks.reply = (packet, reply) => {
    if (armed && packet[1] === 0x01 && packet[2] === row && packet[3] === col) {
      armed = false;
      return null;
    }
    return reply;
  };
}

test('rollback replays the previous binding when it addresses the same three keys', async () => {
  const fw = createFakeFirmware();
  const client = createNexus61XSocdV2Client(fw.deps);
  const previous = { sourceKeys: [keys[1], keys[0], keys[2]], behavior: 'neutral', delay: 5 };
  await client.write(previous);
  fw.sent.length = 0;
  dropNextRead(fw, 3, 1);

  await assert.rejects(client.write(binding, { previous, readback: true }), (err) => {
    assert.equal(err.step, 'commit');
    assert.equal(err.details.rollback.restore.ok, true);
    return true;
  });
  // 3 writes + 2 commits (failure) + 3 rollback clears + 3 replay writes + 3 replay commit checks
  assert.equal(summarize(fw.sent), [
    'W(2,2) W(3,1) W(3,4) R(2,2) R(3,1)',
    'C(2,2) C(3,1) C(3,4)',
    'W(3,1) W(2,2) W(3,4) R(3,1) R(2,2) R(3,4)',
  ].join(' '));
  const restored = await client.read(keys[0]);
  assert.equal(restored.behavior, 'neutral');
  assert.equal(restored.delay, 5);

  // A previous binding on other keys is not replayed; only the clears happen.
  dropNextRead(fw, 3, 1);
  fw.sent.length = 0;
  const elsewhere = { sourceKeys: [{ id: 'KeyS', row: 3, col: 2, keycode: 0x16 }, keys[0], keys[2]], behavior: 'neutral', delay: 5 };
  await assert.rejects(client.write(binding, { previous: elsewhere }), (err) => err.details.rollback.restore === null);
  assert.equal(summarize(fw.sent), 'W(2,2) W(3,1) W(3,4) R(2,2) R(3,1) C(2,2) C(3,1) C(3,4)');
  assert.equal(sameNexus61xSocdV2KeySet(elsewhere, binding), false);
  assert.equal(sameNexus61xSocdV2KeySet(previous, binding), true);
});

test('clear sends [06 02 row col 00] and checks the 5-byte echo; clearGroup reports per-key failures', async () => {
  const fw = createFakeFirmware();
  const client = createNexus61XSocdV2Client(fw.deps);
  await client.write(binding);
  fw.sent.length = 0;

  await client.clear(keys[0]);
  assert.equal(fw.sent.length, 1);
  assert.deepEqual([...fw.sent[0].slice(0, 5)], [0x06, 0x02, 2, 2, 0x00]);
  assert.equal(fw.sent[0].byteLength, 64);
  assert.equal(await client.read(keys[0]), null);

  fw.sent.length = 0;
  await client.clearGroup([keys[1], keys[2]]);
  assert.equal(summarize(fw.sent), 'C(3,1) C(3,4)');
  assert.equal(fw.store.size, 0);

  fw.hooks.reply = (packet, reply) => (packet[2] === 3 && packet[3] === 1 ? reply.slice(0, 10) : reply);
  fw.sent.length = 0;
  await assert.rejects(client.clearGroup(keys), (err) => {
    assert.equal(err.code, 'CLEAR_FAILED');
    assert.equal(err.step, 'clear');
    assert.deepEqual(err.details.results.map((item) => item.ok), [true, false, true]);
    assert.equal(err.details.results[1].error.code, 'REPLY_MISMATCH');
    return true;
  });
  assert.equal(fw.sent.length, 3, 'every key is attempted even after a failure');

  fw.hooks.reply = null;
  fw.hooks.reply = (packet, reply) => { reply[4] = 0x01; return reply; };
  await assert.rejects(client.clear(keys[0]), (err) => err.code === 'REPLY_MISMATCH' && err.step === 'clear');
});

test('verify reports field-level mismatches between the device and the written binding', async () => {
  const fw = createFakeFirmware();
  const client = createNexus61XSocdV2Client(fw.deps);
  await client.write({ sourceKeys: keys, behavior: 'first-priority', delay: 100 });
  // Corrupt what the device reports for KeyA: swap a related coordinate, a keycode, the delay and the mode.
  const stored = fw.store.get('3:1');
  stored[6] = 9;
  stored.set([0x99, 0x00], 11);
  stored.set([0x10, 0x00], 15);
  stored[17] = 3;
  fw.store.set('3:4', new Uint8Array(18).fill(0)); // byte[4] = 0 ⇒ not a SOCD V2 key

  const report = await client.verify({ sourceKeys: keys, behavior: 'first-priority', delay: 100 });
  assert.equal(report.ok, false);
  assert.deepEqual(report.mismatches.map((item) => [item.id, item.field]), [
    ['KeyA', 'relatedA'],
    ['KeyA', 'keycode1'],
    ['KeyA', 'delay'],
    ['KeyA', 'mode'],
    ['KeyD', 'record'],
  ]);
  assert.deepEqual(report.mismatches[0].actual, { row: 2, col: 9 });
  assert.deepEqual(report.mismatches[2], { keyIndex: 1, id: 'KeyA', field: 'delay', expected: 100, actual: 16 });

  // The pure comparator also accepts the decoded form directly.
  const decoded = { keys: [keys[0], { row: 3, col: 1 }, { row: 3, col: 4 }], keycodes: [0x1a, 0x04, 0x07], mode: 0, delay: 100 };
  const record = buildNexus61XSocdV2WriteRecords({ sourceKeys: keys, behavior: 'last-input', delay: 100 })[0];
  assert.deepEqual(compareNexus61XSocdV2Record(decoded, record, { keyIndex: 0, key: keys[0] }), []);
  assert.equal(compareNexus61XSocdV2Record(null, record).length, 1);
  assert.equal(compareNexus61XSocdV2Record(undefined, record)[0].field, 'mode');
});

test('read-back problems during write({ readback }) do not turn a successful write into a failure', async () => {
  const fw = createFakeFirmware();
  fw.hooks.onSend = (packet, count) => { if (count === 7) throw new Error('readback glitch'); };
  const result = await createNexus61XSocdV2Client(fw.deps).write(binding, { readback: true });
  assert.equal(result.ok, true);
  assert.equal(result.readback.ok, false);
  assert.equal(result.readback.mismatches[0].field, 'read');
  assert.match(result.readback.mismatches[0].actual, /readback glitch/);
});

test('SDK-shaped replies (DataView / typed arrays) are normalized and checked like Uint8Array', async () => {
  const fw = createFakeFirmware();
  const asDataView = async (packet) => {
    const reply = await fw.send(packet);
    return reply ? new DataView(reply.buffer, reply.byteOffset, reply.byteLength) : null;
  };
  const client = createNexus61XSocdV2Client({ ...fw.deps, send: asDataView, timeout: 250 });
  const result = await client.write(binding, { readback: true });
  assert.equal(result.readback.ok, true);
  assert.equal(fw.sent.length, 9);
  assert.deepEqual([...normalizeNexus61xSocdV2Reply(new DataView(new Uint8Array([6, 1, 2, 3]).buffer))], [6, 1, 2, 3]);
  assert.deepEqual([...normalizeNexus61xSocdV2Reply([6, 1])], [6, 1]);
  assert.throws(() => normalizeNexus61xSocdV2Reply(null), (err) => err.code === 'NO_REPLY');
  assert.throws(() => normalizeNexus61xSocdV2Reply('0601'), (err) => err.code === 'NO_REPLY');
  assert.throws(() => createNexus61XSocdV2Client({}), TypeError);
});

test('clear request encoder and behavior helpers appended to the constants module', () => {
  const request = buildNexus61XSocdV2ClearRequest({ row: 3, col: 4 });
  assert.ok(request instanceof Uint8Array && request.byteLength === 64);
  assert.deepEqual([...request.slice(0, 5)], [0x06, 0x02, 3, 4, 0x00]);
  assert.throws(() => buildNexus61XSocdV2ClearRequest({ row: 256, col: 0 }), RangeError);
  assert.deepEqual(NEXUS61X_SOCD_V2_BEHAVIORS.map((_, index) => nexus61xSocdV2BehaviorFromMode(index)), [...NEXUS61X_SOCD_V2_BEHAVIORS]);
  assert.equal(nexus61xSocdV2BehaviorFromMode(4), null);
});

test('HID keycode resolver covers the 61X key cap labels and refuses unknown caps', () => {
  assert.equal(resolveNexus61xHidKeyCode({ id: 'KeyW', label: 'W' }), 0x1a);
  assert.equal(resolveNexus61xHidKeyCode({ id: 'Digit1', label: '1' }), 0x1e);
  assert.equal(resolveNexus61xHidKeyCode({ id: 'Escape', label: 'Esc' }), 0x29);
  assert.equal(resolveNexus61xHidKeyCode({ id: 'Space', label: 'Space' }), 0x2c);
  assert.equal(resolveNexus61xHidKeyCode({ id: 'ShiftRight', label: 'Shift' }), 0xe5);
  assert.equal(resolveNexus61xHidKeyCode({ id: 'ControlLeft', label: 'Ctrl' }), 0xe0);
  assert.equal(resolveNexus61xHidKeyCode({ id: 'MetaLeft', label: 'Win' }), 0xe3);
  assert.equal(resolveNexus61xHidKeyCode({ id: 'AltRight', label: 'Alt' }), 0xe6);
  assert.equal(resolveNexus61xHidKeyCode({ id: 'Semicolon', label: ';' }), 0x33);
  assert.equal(resolveNexus61xHidKeyCode({ id: 'Quote', label: "'" }), 0x34);
  assert.equal(resolveNexus61xHidKeyCode({ id: 'Backslash', label: '\\' }), 0x31);
  assert.equal(resolveNexus61xHidKeyCode({ id: 'ContextMenu', label: 'Menu' }), 0x65);
  assert.equal(resolveNexus61xHidKeyCode({ id: 'Fn', label: 'FN1' }), null);
  assert.equal(resolveNexus61xHidKeyCode({ id: 'Fn', label: 'FN1', keycode: 0x00ff }), 0xff);
  assert.equal(resolveNexus61xHidKeyCode({ label: 'Shift' }), 0xe1);
  assert.equal(resolveNexus61xHidKeyCode('F5'), 0x3e);
  assert.equal(resolveNexus61xHidKeyCode('unknown'), null);
  assert.equal(resolveNexus61xHidKeyCode(null), null);
});
