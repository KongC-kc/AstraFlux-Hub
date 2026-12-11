/**
 * 只读防护（首次接触新机型排查用）—— 纯逻辑模块
 *
 * 不依赖 React / SDK / DOM，可同时被浏览器 bundle（Vite）与 `node:test` 直接加载。
 *
 * 设计要点：
 *  1. `WRITE_METHOD_NAMES` 是**显式清单**：由 `KeyboardService.prototype` 枚举出的全部方法（枚举时 77 个）
 *     逐个人工确认后收录，只包含「会写设备 / 会提交 Flash / 会改变设备状态」的方法；不靠命名正则猜测。
 *     已确认不拦的方法另列在 `NON_WRITE_METHOD_NAMES`（附原因），两份清单互不重叠。
 *  2. `installReadOnlyGuard(service)` 只包装清单内的方法。`service.readOnly` 为真值时不调用原方法，
 *     `console.warn('[ReadOnly] 已阻止写入:', 方法名, 参数摘要)`、派发浏览器事件 `sparklink:readonly-blocked`
 *     （`detail: { method }`，供界面弹「写入被拦截」提示；非浏览器环境没有 dispatchEvent 时静默跳过）
 *     并返回 `false`。原方法是 async 时返回 `Promise<false>`，以保持调用方 `await / .then / .catch` 的既有约定
 *     （原方法失败时也是在 async 内 `return false`）。
 *  3. 幂等：原方法保存在模块级 `WeakMap<service, Map<方法名, 原函数>>` 里，重复安装不会叠加包装。
 *  4. 绕过 service 直接拿 `keyboardService.sdk.*` 写设备的调用点（例如 SOCD V2 面板走
 *     `sdk.sendCustomProtocol`）不受本清单约束，那些路径必须先调用 `keyboardService.assertWritable()`。
 */

// ─────────────────────────────────────────────────────────────────────────────
// ① 会写设备的方法（显式清单，逐个人工确认）
// ─────────────────────────────────────────────────────────────────────────────

export const WRITE_METHOD_NAMES = Object.freeze([
  // 改键：sdk.setKeyCode
  'setKeycode',

  // 高级键：sdk.setHigherKeyXXX + GFSParamSave('HigherKey')
  'setSocdBinding',
  'setDksBinding',
  'setMptBinding',
  'setMtBinding',
  'setTglBind',
  'setEndBinding',
  'setRsBinding',
  'clearHigherKey', // sdk.setHigherKeyNONE + 提交
  'saveHigherKey', // GFSParamSave('HigherKey')

  // 触发性能：sdk.setPerformance（单键 / 读改写合并 / 批量）+ 提交
  'setPerformance',
  'applyKeyPerformance',
  'writePerformanceBatch',
  'setShakeOptimization', // sdk.setShakeOptimizationSwitch + 提交
  'setDefaultAxis', // sdk.setDefaultAxis

  // 灯光：sdk.setLightingCustom / setLightingBase / setLightingPalette / setDecorate1Custom / setLightingSleepTime
  'setCustomKeyLighting',
  'saveCustomLighting', // GFSParamSave('Lighting')
  'setLightingBase',
  'setLightingPalette',
  'setDecorateCustom',
  'setLightingSleepTime',

  // NEXUS61X 下灯（WP-F1 上下灯位独立调色）：私有 Qr(t=2, …) 编码 + sendCustomProtocol 写入；
  // 上灯每键颜色走公开 SDK setLightingCustom，下灯每键颜色走 setLightingDirectDrive。下灯协议自带写入确认，不调 GFSParamSave。
  'setLowerLightingBase',
  'setLowerLightingPalette',
  'setLowerLightingCorrection',
  'setLowerLightingCustomPacket',
  'setNexus61xUpperCustomLighting',
  'setNexus61xLowerCustomLightingDirectDrive',
  'setNexus61xDualColorEnabled',
  'setNexus61xBottomSyncEnabled',
  'setNexus61xFnHintEnabled',
  'applyNexus61xLowerSolidColor',
  'clearNexus61xLowerSolidColor',
  'applyNexus61xDualColorSolid',

  // 校准与复位：进入/退出校准锁定、恢复出厂
  'startCalibration', // sdk.calibrationStart：进入校准模式并锁定键盘输入
  'finishCalibration', // sdk.calibrationEnd + GFSParamSave('Calibration')
  'forceExitCalibration', // → finishCalibration
  'restoreFactory', // sdk.GFSRestore + 提交
  'emergencyInputRecovery', // calibrationEnd + GFSRestore×2 + 提交×2

  // 系统 / 板载配置 / 回报率
  'setBoardConfig', // sdk.setConfig：切换板载配置槽
  'setBoardConfigName', // sdk.setConfigName + GFSParamSave('Layout')
  'setRateOfReturn', // sdk.setUSBMode + sdk.setRateOfReturn + 提交 + USB 复位重连
  'setUSBMode', // sdk.setUSBMode + 提交
  'setSystemType', // sdk.setSystemType + GFSParamSave('Layout')

  // 宏：sdk.setMacroMode / setMacroData + 提交
  'setMacroMode',
  'setMacroData',
  'saveMacroToHardware',
  'clearMacroHardware',

  // Flash 提交总闸：sdk.GFSParamSave
  'paramSave',
]);

// ─────────────────────────────────────────────────────────────────────────────
// ② 已确认「不拦」的方法（显式清单，附原因；与 ① 互不重叠）
// ─────────────────────────────────────────────────────────────────────────────

export const NON_WRITE_METHOD_NAMES = Object.freeze([
  // 会话 / 连接：只打开或关闭 HID 句柄并握手，不发送 output report。
  // 已静态核对 sdk-keyboard-v2@1.0.29：sdk.init → hidService.initAndConnectDevice → open()
  // 只做 device.open() + 注册 inputreport 监听；sdk.closeDevice 只做 device.close()。
  'initSDK',
  'autoConnect',
  'requestPermission',
  'switchDevice',
  'listAuthorizedDevices',
  'closeDevice',
  // 回报率切换后的自愈重连：关闭句柄 → 重新枚举 → autoConnect，本身不写设备
  // （真正写设备的 setRateOfReturn 已被拦，单独调用它只剩「断开再连接」的效果）
  'handleRateChangeResetSequence',

  // 只读回读：发查询包、等待应答，不改变设备状态
  'getADCSample',
  'getAxisList',
  'getBoardConfigList',
  'getBoardConfigNames',
  'getCalibrationStatus',
  'getCurrentBoardConfig',
  'getDecorateCustom',
  'getDefaultAxis',
  'getHardwareInfo',
  'getHigherKey',
  'getKeyMatrix',
  'getKeyStatus',
  'getLightingAreas',
  'getLightingBase',
  'getLightingCustom',
  'getLightingSleepTime',
  'getMacroAllData',
  'getMacroData',
  'getMacroMode',
  'getMacroSpaceInfo',
  'getPerformance',
  'getRateOfReturn',
  'getRoute',
  'getShakeOptimization',
  'getSystemType',
  'getUSBModeStatus',
  'getUSBModeStored',
  'isDoubleLighting',
  // NEXUS61X 下灯只读回读（WP-F1）：Qr 查询 + parseCapabilities / decode*，不写设备
  'getNexus61xLightingCapabilities',
  'getLowerLightingBase',
  'getLowerLightingPalette',
  'getLowerLightingCorrection',
  'getLowerLightingSaved',
  'getLowerLightingDisplay',
  'getLowerLightingState',
  'getNexus61xDualColorState',
  'getNexus61xUpperCustomLighting',
  'getNexus61xBottomSync',
  'getNexus61xFnHint',
  'loadAllHigherKeys',
  'readAllPerformance',

  // 内部状态 / 广播：只改内存，不触达设备
  'emitChange',
  'subscribe',
  '_clearAllSdkQueues',
  '_resetDeviceHandle',
  '_isCurrentConnection', // 只比对内存里的会话令牌 / 连接状态，不触达设备

  // 本模块（WP-C）新增：本地开关与诊断（_recordDiagnostics 只组装对象并 console.log）
  'setReadOnly',
  'assertWritable',
  'getDiagnostics',
  'getFirmwareState', // 仅读取当前会话的固件判定
  '_recordDiagnostics',
  // NEXUS61X 下灯只读能力探测摘要（后台回读并入诊断；只读，不写设备）
  '_probeNexus61xLightingSummary',
]);

/** 返回写方法清单的副本（供设置页展示与测试断言，修改副本不影响清单本身）。 */
export function listWriteMethods() {
  return [...WRITE_METHOD_NAMES];
}

// ─────────────────────────────────────────────────────────────────────────────
// ③ 守卫安装
// ─────────────────────────────────────────────────────────────────────────────

const GUARD_STATE = new WeakMap();

/** 单条参数的简短摘要：只描述形状，不展开大对象 / 字节数组，避免把 6×21 灯光矩阵整份打进控制台。 */
const SUMMARY_MAX_LENGTH = 120;

function summarizeValue(value) {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'undefined':
      return 'undefined';
    case 'number':
    case 'boolean':
    case 'bigint':
      return String(value);
    case 'string':
      return JSON.stringify(value.length > 24 ? `${value.slice(0, 24)}…` : value);
    case 'symbol':
      return value.toString();
    case 'function':
      return '[fn]';
    default:
      break;
  }
  if (Array.isArray(value)) return `Array(${value.length})`;
  if (ArrayBuffer.isView(value)) return `${value.constructor?.name || 'TypedArray'}(${value.length ?? value.byteLength})`;
  const keys = Object.keys(value);
  if (keys.length === 0) return '{}';
  return `{${keys.slice(0, 6).join(',')}${keys.length > 6 ? ',…' : ''}}`;
}

/** 参数摘要：`setKeycode({layer:0,row:1,col:0,keycode:4})` → `{layer,row,col,keycode}`。 */
export function summarizeArgs(args) {
  const summary = (args || []).map((arg) => summarizeValue(arg)).join(', ');
  return summary.length > SUMMARY_MAX_LENGTH ? `${summary.slice(0, SUMMARY_MAX_LENGTH)}…` : summary;
}

function isAsyncFunction(fn) {
  return fn?.constructor?.name === 'AsyncFunction';
}

/**
 * 写入被拦截时派发的浏览器事件名（`window.addEventListener(READ_ONLY_BLOCKED_EVENT, ...)`）。
 * `detail: { method }`，method 为被拦截的 service 方法名（如 `setKeycode` / `paramSave`）。
 */
export const READ_ONLY_BLOCKED_EVENT = 'sparklink:readonly-blocked';

/**
 * 派发「写入被只读模式拦截」事件。只在全局对象同时具备 `dispatchEvent` 与 `CustomEvent` 时派发
 * （浏览器 / Electron 渲染进程；纯 Node 环境没有全局 dispatchEvent，直接跳过），
 * 任何异常都吞掉——提示失败绝不能影响拦截本身的返回约定。
 * @returns {boolean} 是否真的派发了事件
 */
export function notifyReadOnlyBlocked(method) {
  try {
    if (typeof globalThis.dispatchEvent !== 'function' || typeof globalThis.CustomEvent !== 'function') {
      return false;
    }
    globalThis.dispatchEvent(new globalThis.CustomEvent(READ_ONLY_BLOCKED_EVENT, { detail: { method } }));
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * 给 service 安装只读守卫（幂等）。
 * @param {object} service 带 `readOnly` 布尔属性的服务实例（如 keyboardService）
 * @returns {object} 同一个 service（便于链式/内联使用）
 */
export function installReadOnlyGuard(service) {
  if (!service || (typeof service !== 'object' && typeof service !== 'function')) {
    throw new TypeError('installReadOnlyGuard: 需要一个对象类型的 service 实例');
  }

  let state = GUARD_STATE.get(service);
  if (!state) {
    state = { originals: new Map(), blocked: new Map() };
    GUARD_STATE.set(service, state);
  }

  for (const name of WRITE_METHOD_NAMES) {
    if (typeof state.originals.get(name) === 'function') continue; // 已包装：幂等

    const original = service[name];
    if (typeof original !== 'function') {
      // 该实例上暂无此方法：记为 null，之后再次安装时若出现再包装
      state.originals.set(name, null);
      continue;
    }

    state.originals.set(name, original);
    const asyncReturn = isAsyncFunction(original);
    const guarded = function readOnlyGuarded(...args) {
      if (service.readOnly) {
        console.warn('[ReadOnly] 已阻止写入:', name, summarizeArgs(args));
        state.blocked.set(name, (state.blocked.get(name) || 0) + 1);
        // 界面层据此弹「只读模式：已阻止写入」提示（用户点了没反应会以为坏了）；非浏览器环境为 no-op
        notifyReadOnlyBlocked(name);
        return asyncReturn ? Promise.resolve(false) : false;
      }
      return original.apply(this, args);
    };
    // 保留原方法名 / 形参个数，方便断点与堆栈阅读
    Object.defineProperty(guarded, 'name', { value: name, configurable: true });
    Object.defineProperty(guarded, 'length', { value: original.length, configurable: true });
    service[name] = guarded;
  }

  return service;
}

/** 某方法当前是否已被守卫包装。 */
export function isWriteMethodGuarded(service, name) {
  return typeof GUARD_STATE.get(service)?.originals?.get(name) === 'function';
}

/** 被拦截写入的统计：`{ total, byMethod }`（副本）。 */
export function getBlockedWrites(service) {
  const blocked = GUARD_STATE.get(service)?.blocked;
  const byMethod = {};
  let total = 0;
  if (blocked) {
    for (const [name, count] of blocked) {
      byMethod[name] = count;
      total += count;
    }
  }
  return { total, byMethod };
}

// ─────────────────────────────────────────────────────────────────────────────
// ④ 只读开关的取值与断言
// ─────────────────────────────────────────────────────────────────────────────

export const READ_ONLY_STORAGE_KEY = 'sparklink_read_only_mode';
export const READ_ONLY_URL_PARAM = 'readonly';
export const READ_ONLY_ERROR_MESSAGE = '[ReadOnly] 当前为只读模式，已阻止写入';

/** 把 `'1' | 'true' | '0' | 'false'` 解析为布尔；未提供或无法识别时返回 `undefined`（交给下一优先级）。 */
export function parseReadOnlyFlag(raw) {
  if (raw === null || raw === undefined) return undefined;
  const value = String(raw).trim().toLowerCase();
  if (value === '1' || value === 'true') return true;
  if (value === '0' || value === 'false') return false;
  return undefined;
}

/**
 * 解析只读开关初值：URL 参数 `?readonly=1|true`（`0|false` 为显式关闭）优先，
 * 其次 localStorage（`sparklink_read_only_mode`），都没有时取 `defaultReadOnly`（默认 `false`）。
 * NEXUS61X 测试版把 `defaultReadOnly` 设为 true（见 keyboardService.js 构造函数）：
 * 首次接触默认只读，用户在设置页关掉（持久化 `0`）或用 `?readonly=0` 都能关闭。
 * @param {{ search?: string, storage?: { getItem(key: string): string | null } | null, defaultReadOnly?: boolean }} [options]
 */
export function resolveInitialReadOnly({ search = '', storage = null, defaultReadOnly = false } = {}) {
  let fromUrl;
  try {
    fromUrl = parseReadOnlyFlag(new URLSearchParams(search).get(READ_ONLY_URL_PARAM));
  } catch (e) {
    fromUrl = undefined;
  }
  if (fromUrl !== undefined) return fromUrl;

  try {
    if (storage && typeof storage.getItem === 'function') {
      const stored = parseReadOnlyFlag(storage.getItem(READ_ONLY_STORAGE_KEY));
      if (stored !== undefined) return stored;
    }
  } catch (e) {
    // localStorage 不可用（隐私模式 / 非浏览器环境）→ 落到调用方给的默认值
  }
  return defaultReadOnly === true;
}

/** 其它模块在绕过 service 方法直接写设备前应调用的断言：只读时抛错，否则返回 true。 */
export function assertWritable(readOnly) {
  if (readOnly) {
    throw new Error(READ_ONLY_ERROR_MESSAGE);
  }
  return true;
}

// ─────────────────────────────────────────────────────────────────────────────
// ⑤ 连接诊断（结构化、SN 打码）+ 会话令牌（后台回读只补全属于自己那次连接的快照）
// ─────────────────────────────────────────────────────────────────────────────

export const DIAGNOSTICS_LOG_PREFIX = '[SparkLink HID][诊断]';

/** 非负整数 → `0x1CA6` 形式的十六进制字符串；非法值返回 null。 */
export function toHex(value, digits = 4) {
  const num = Number(value);
  if (!Number.isInteger(num) || num < 0) return null;
  return '0x' + num.toString(16).toUpperCase().padStart(digits, '0');
}

/** SN 打码：只保留末 4 位（`ABCDEFGH` → `****EFGH`）；长度 ≤ 4 的整体打码；空值返回 null。 */
export function maskSerial(serial) {
  if (serial === null || serial === undefined) return null;
  const text = String(serial).replace(/\0/g, '').trim();
  if (!text) return null;
  return text.length <= 4 ? '****' : `****${text.slice(-4)}`;
}

/** 日志里不得出现 SN 原文的字段名（sdk-keyboard-v2 getDevicesInfo() 返回的是扁平对象，字段名 `sn`）。 */
const SERIAL_LIKE_KEYS = Object.freeze(['sn', 'serialNumber']);

/**
 * 设备信息的脱敏副本（只用于日志 / 诊断输出）：浅拷贝并把 `sn` / `serialNumber` 打码，
 * 其余非敏感字段（type / subType / boardId / appVersion / pcbVersion / runModeVersion / timestamp …）原样保留。
 * 不改变入参——`this.deviceInfo` 里的原值仍供硬件参数页等既有逻辑使用。空 SN（打码后为 null）保持原样（本就不含信息）。
 */
export function maskDeviceInfo(info) {
  if (!info || typeof info !== 'object') return info;
  const copy = { ...info };
  for (const key of SERIAL_LIKE_KEYS) {
    if (copy[key] === undefined || copy[key] === null) continue;
    const masked = maskSerial(copy[key]);
    if (masked !== null) copy[key] = masked;
  }
  return copy;
}

/** 设备身份串 `${vendorId}:${productId}`（十进制，与 normalizeDeviceList 条目的 id 一致）；缺任一字段返回 null。 */
export function deviceIdentity(device) {
  if (!device || device.vendorId === undefined || device.vendorId === null || device.productId === undefined || device.productId === null) {
    return null;
  }
  return `${device.vendorId}:${device.productId}`;
}

/**
 * 会话令牌：每次成功握手生成一个**新对象**（引用相等即「同一次连接」），携带连接序号、设备身份与句柄 id，
 * 供后台回读闭包对照。诊断快照里只放可序列化的 `connectionSeq`，令牌本身留在 service 内部。
 */
export function createConnectionToken(seq, device) {
  return Object.freeze({
    seq: Number.isInteger(seq) ? seq : null,
    identity: deviceIdentity(device),
    deviceId: device?.id ?? null,
  });
}

/**
 * 令牌是否仍是 service 的当前会话：同一引用 + 仍处于连接状态 + 当前句柄身份一致。
 * 身份 / 句柄 id 缺失（无法判定）时不据此否决，只看引用与连接状态。
 * 切换到另一台设备、拔出、或同型号重连（新令牌）都会判定为「已失效」。
 */
export function isCurrentConnectionToken(token, currentToken, { connected = false, device = null } = {}) {
  if (!token || token !== currentToken || connected !== true) return false;
  const identity = deviceIdentity(device);
  if (identity !== null && token.identity !== null && identity !== token.identity) return false;
  if (token.deviceId !== null && device?.id !== undefined && device?.id !== null && device.id !== token.deviceId) return false;
  return true;
}

/** HID collection 树 → 仅含 `usagePage / usagePageHex / usage` 的扁平列表（不含 report 描述符等其它信息）。 */
export function summarizeCollections(collections) {
  const out = [];
  const walk = (list) => {
    if (!Array.isArray(list)) return;
    for (const collection of list) {
      if (!collection || typeof collection !== 'object') continue;
      if (collection.usagePage !== undefined || collection.usage !== undefined) {
        out.push({
          usagePage: collection.usagePage ?? null,
          usagePageHex: toHex(collection.usagePage),
          usage: collection.usage ?? null,
        });
      }
      if (Array.isArray(collection.children) && collection.children.length > 0) {
        walk(collection.children);
      }
    }
  };
  walk(collections);
  return out;
}

/**
 * 构造一份诊断对象（可安全对外复制：不含 SN 原文）。
 * `connectionSeq` 是本次连接的序号（每次成功握手 +1），用于把快照与控制台里的「后台回读」日志对照。
 * @param {{ device?: object, profile?: object, readOnly?: boolean, serialNumber?: string|null,
 *           appVersion?: string|null, matrixKeyCount?: number|null, readback?: string,
 *           connectionSeq?: number|null, capturedAt?: string }} input
 */
export function buildDiagnostics({
  device = null,
  profile = null,
  readOnly = false,
  serialNumber = null,
  appVersion = null,
  matrixKeyCount = null,
  readback = 'pending',
  connectionSeq = null,
  capturedAt = new Date().toISOString(),
} = {}) {
  return {
    capturedAt,
    connectionSeq: connectionSeq ?? null,
    readOnly: readOnly === true,
    vendorId: device?.vendorId ?? null,
    vendorIdHex: toHex(device?.vendorId),
    productId: device?.productId ?? null,
    productIdHex: toHex(device?.productId),
    productName: String(device?.productName || '').replace(/\0/g, '').trim() || null,
    snMasked: maskSerial(serialNumber ?? device?.serialNumber),
    collections: summarizeCollections(device?.collections),
    appVersion: appVersion ?? null,
    profile: { id: profile?.id ?? null, name: profile?.name ?? null },
    matrixKeyCount: matrixKeyCount ?? null,
    readback,
  };
}

/** 用后台回读到的字段补全同一份诊断对象（原地更新，保持控制台里是同一个对象引用）。 */
export function enrichDiagnostics(diagnostics, patch = {}) {
  if (!diagnostics || typeof diagnostics !== 'object') return diagnostics;
  Object.assign(diagnostics, patch, { readbackAt: new Date().toISOString() });
  return diagnostics;
}

/** 深拷贝诊断对象（调用方拿到的是副本，改动不会污染 service 内部状态）。 */
export function cloneDiagnostics(diagnostics) {
  if (!diagnostics || typeof diagnostics !== 'object') return null;
  try {
    return JSON.parse(JSON.stringify(diagnostics));
  } catch (e) {
    return { ...diagnostics };
  }
}

/** 单行诊断 JSON 的体积上限（字符数）；超出时把 collections 折叠成数量，避免日志文件被撑大。 */
export const DIAGNOSTICS_LINE_MAX_LENGTH = 4096;

/**
 * 诊断快照的单行 JSON（给日志文件用）。Electron 主进程的 `console-message` 只能拿到文本，
 * `console.log(prefix, 对象)` 落到 app.log 里是 `[object Object]`，用户回传日志时看不到内容；
 * 所以每条诊断日志在对象形式之外再输出一行本函数的结果（同一前缀，便于过滤）。
 * 入参是 buildDiagnostics / enrichDiagnostics 产出的快照（本身不含 SN 原文），这里只做序列化与体积控制：
 * 超过 DIAGNOSTICS_LINE_MAX_LENGTH 时 collections 只保留数量（`collectionsCount`），其余字段原样。
 */
export function formatDiagnosticsLine(diagnostics) {
  if (!diagnostics || typeof diagnostics !== 'object') return JSON.stringify(diagnostics ?? null);
  const line = JSON.stringify(diagnostics);
  if (line.length <= DIAGNOSTICS_LINE_MAX_LENGTH) return line;
  const { collections, ...rest } = diagnostics;
  return JSON.stringify({ ...rest, collectionsCount: Array.isArray(collections) ? collections.length : null, collectionsOmitted: true });
}
