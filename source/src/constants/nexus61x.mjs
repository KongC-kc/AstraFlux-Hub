export const NEXUS61X_DEVICE = Object.freeze({
  vendorId: 0x1ca6,
  productId: 0x6a07,
  usagePage: 0xffb0,
  usage: 0x01,
  model: 'Nexus61X',
  displayName: 'Nexus 61X',
});

export const NEXUS61X_SOCD_V2_MIN_FIRMWARE = '0.0.6.0';
export const NEXUS61X_SOCD_V2_BEHAVIORS = Object.freeze([
  'last-input',
  'first-priority',
  'second-priority',
  'neutral',
]);

export function normalizeNexusModel(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s._-]+/gu, '');
}

/** The exact public Nexus hardware identity; Aura (0x6A05) is deliberately different. */
export function isNexus61XDevice(device = {}) {
  if (
    Number(device.vendorId) === NEXUS61X_DEVICE.vendorId &&
    Number(device.productId) === NEXUS61X_DEVICE.productId
  ) {
    return true;
  }
  return [device.model, device.productName].some((name) => {
    const normalized = normalizeNexusModel(name);
    return normalized === 'nexus61x' || normalized === '61x';
  });
}

function parseFirmwareVersion(value) {
  if (typeof value !== 'string') return null;
  const match = /^\s*v?(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?(?:[-+][\w.-]+)?\s*$/i.exec(value);
  if (!match) return null;
  return match.slice(1, 5).map((part) => Number(part || 0));
}

/** Mirrors the vendor's public model-and-appVersion gate for the distinct SOCD V2 command. */
export function supportsNexus61XSocdV2(device = {}, appVersion) {
  if (!isNexus61XDevice(device)) return false;
  const version = parseFirmwareVersion(appVersion);
  if (!version) return false;
  const [major, minor, patch] = version;
  return major > 0 || minor > 0 || patch >= 6;
}

function assertIntegerRange(value, min, max, name) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer from ${min} to ${max}`);
  }
}

function validateSocdV2Binding(binding) {
  const { sourceKeys, behavior, delay } = binding ?? {};
  if (!Array.isArray(sourceKeys) || sourceKeys.length !== 3) {
    throw new TypeError('NEXUS61X SOCD V2 requires exactly three source keys');
  }
  if (!NEXUS61X_SOCD_V2_BEHAVIORS.includes(behavior)) {
    throw new TypeError('Unsupported NEXUS61X SOCD V2 behavior');
  }
  assertIntegerRange(delay, 0, 0xffff, 'delay');
  const ids = new Set();
  const coords = new Set();
  for (const key of sourceKeys) {
    if (!key || typeof key.id !== 'string' || !key.id) {
      throw new TypeError('Every NEXUS61X SOCD V2 source key needs a stable id');
    }
    assertIntegerRange(key.row, 0, 0xff, 'row');
    assertIntegerRange(key.col, 0, 0xff, 'col');
    assertIntegerRange(key.keycode, 0, 0xffff, 'keycode');
    const coord = key.row * 0x100 + key.col;
    if (ids.has(key.id) || coords.has(coord)) {
      throw new TypeError('NEXUS61X SOCD V2 source keys must have distinct ids and coordinates');
    }
    ids.add(key.id);
    coords.add(coord);
  }
}

/** Encode the three hardware records after exact-model/version validation by the caller. */
export function buildNexus61XSocdV2WriteRecords(binding) {
  validateSocdV2Binding(binding);
  const { sourceKeys, behavior, delay } = binding;
  const priorityIndex = behavior === 'first-priority' ? 0 : behavior === 'second-priority' ? 1 : -1;
  const behaviorIndex = NEXUS61X_SOCD_V2_BEHAVIORS.indexOf(behavior);

  return sourceKeys.map((activeKey) => {
    const relatedKeys = sourceKeys.filter((key) => key !== activeKey);
    const priorityKey = priorityIndex < 0 ? null : sourceKeys[priorityIndex];
    if (priorityKey && relatedKeys[1] === priorityKey) relatedKeys.reverse();
    const [otherKeyA, otherKeyB] = relatedKeys;
    const packet = new Uint8Array(64);
    packet.set([
      0x06, 0x02,
      activeKey.row, activeKey.col,
      0x0a,
      otherKeyA.row, otherKeyA.col,
      otherKeyB.row, otherKeyB.col,
    ]);
    const view = new DataView(packet.buffer);
    view.setUint16(9, activeKey.keycode, true);
    view.setUint16(11, otherKeyA.keycode, true);
    view.setUint16(13, otherKeyB.keycode, true);
    view.setUint16(15, delay, true);
    packet[17] = priorityKey ? (activeKey === priorityKey ? 1 : 2) : behaviorIndex;
    return packet;
  });
}

export function buildNexus61XSocdV2ReadRequest({ row, col }) {
  assertIntegerRange(row, 0, 0xff, 'row');
  assertIntegerRange(col, 0, 0xff, 'col');
  const request = new Uint8Array(64);
  request.set([0x06, 0x01, row, col]);
  return request;
}

export function assertNexus61XSocdV2Reply(reply, expectedPrefix) {
  if (!(reply instanceof Uint8Array) || reply.byteLength !== 64) {
    throw new Error('NEXUS61X SOCD V2 reply must be exactly 64 bytes');
  }
  for (let index = 0; index < expectedPrefix.length; index += 1) {
    if (reply[index] !== expectedPrefix[index]) {
      throw new Error(`NEXUS61X SOCD V2 reply mismatch at byte ${index}`);
    }
  }
  return reply;
}

export function decodeNexus61XSocdV2Record(reply, activeKey) {
  assertNexus61XSocdV2Reply(reply, [0x06, 0x01, activeKey.row, activeKey.col]);
  if (reply[4] !== 0x0a) return null;
  const view = new DataView(reply.buffer, reply.byteOffset, reply.byteLength);
  const mode = reply[17];
  if (![0, 1, 2, 3].includes(mode)) {
    throw new Error(`Unsupported NEXUS61X SOCD V2 mode ${mode}`);
  }
  return {
    keys: [activeKey, { row: reply[5], col: reply[6] }, { row: reply[7], col: reply[8] }],
    keycodes: [view.getUint16(9, true), view.getUint16(11, true), view.getUint16(13, true)],
    mode,
    delay: view.getUint16(15, true),
  };
}

// ── Appended for the Hub SOCD V2 client (WP-B); nothing above this line changes ──

/**
 * Clear one key's SOCD V2 record: `[06 02 row col 00]` in a 64-byte packet.
 * The device is expected to echo the first 5 bytes.
 */
export function buildNexus61XSocdV2ClearRequest({ row, col } = {}) {
  assertIntegerRange(row, 0, 0xff, 'row');
  assertIntegerRange(col, 0, 0xff, 'col');
  const request = new Uint8Array(64);
  request.set([0x06, 0x02, row, col, 0x00]);
  return request;
}

/** Map the vendor mode byte (0..3) to its behavior name; `null` for unknown values. */
export function nexus61xSocdV2BehaviorFromMode(mode) {
  return NEXUS61X_SOCD_V2_BEHAVIORS[mode] ?? null;
}
