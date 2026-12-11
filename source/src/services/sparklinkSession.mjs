export const DEVICE_INFO_TIMEOUT_MS = 1000;
export const HEARTBEAT_INTERVAL_MS = 1000;
const FRAME_SIZE = 64;
const COMMAND_TIMEOUT_MS = 300;

export function isSessionDevice(device) {
  return device?.vendorId === 7334 && [27141, 27145, 27143, 27146].includes(device.productId)
    && Array.isArray(device.collections)
    && device.collections.some(c => c.usagePage === 65456 && c.usage === 1);
}

export function buildSessionFrame(cmd, arg = 0) {
  const frame = new Uint8Array(FRAME_SIZE);
  frame.set([10, cmd]);
  new DataView(frame.buffer).setUint32(2, arg, true);
  return frame;
}

export function deriveAnswer(x) {
  let t = x >>> 0;
  t = (t + (((t << 4) + 2816721245) ^ (t + 2654435769) ^ ((t >>> 5) + 731181166))) >>> 0;
  return (t + (((t << 4) + 1561899945) ^ (t + 2654435769) ^ ((t >>> 5) + 3295553304))) >>> 0;
}

export function sameBytes(a, b) {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

export function padAuraFrame(frame) {
  if (!(frame instanceof Uint8Array) || frame.length >= FRAME_SIZE || frame[0] !== 10 || frame[1] !== 1) return frame;
  const size = frame[2] === 1 ? 4 : frame[2] === 2 ? 8 : 0;
  if (!size || frame.length < size || frame[3] > 2 || frame.subarray(size).some(byte => byte !== 0)) return frame;
  const padded = new Uint8Array(FRAME_SIZE);
  padded.set(frame);
  return padded;
}

export class SessionTimeoutError extends Error {
  constructor(ms) {
    super(`设备命令 ${ms}ms 未收到应答`);
    this.name = 'SessionTimeoutError';
  }
}

export class FactoryRestoreNoReplyError extends Error {
  constructor() {
    super('恢复出厂指令已发送，但设备未回复');
    this.name = 'FactoryRestoreNoReplyError';
  }
}

export class FirmwareRecoveryError extends Error {
  constructor() {
    super('设备处于固件恢复模式，请先在设备设置中刷入正确固件');
    this.name = 'FirmwareRecoveryError';
  }
}

export class AuthenticationError extends Error {
  constructor(status) {
    const reason = status === 1 ? 'KEY 校验错误' : status === 2 ? '没有有效随机数' : '未定义的认证状态';
    super(`NexusHID 认证未通过（状态 ${status}：${reason}）`);
    this.name = 'AuthenticationError';
    this.status = status;
  }
}

export class AuthEchoOnlyError extends Error {
  constructor() {
    super('NexusHID 认证命令只收到请求回显');
    this.name = 'AuthEchoOnlyError';
  }
}

function requireFrame(frame) {
  if (!(frame instanceof Uint8Array) || frame.byteLength !== FRAME_SIZE) {
    throw new TypeError('NexusHID 命令必须为 64 字节 Uint8Array');
  }
}

export class SparkLinkHidSession {
  constructor({ getDevice, assertAccess = () => {}, afterResponse = () => {} }) {
    this.getDevice = getDevice;
    this.assertAccess = assertAccess;
    this.afterResponse = afterResponse;
    this.authenticated = false;
    this.stopped = false;
    this.suspended = false;
    this.challengeSeen = false;
    this.authenticationRequired = false;
    this.legacy = false;
    this.recovery = false;
    this.heartbeatPending = false;
    this.lastTraffic = 0;
    this.queue = Promise.resolve();
    this.cancelRequest = null;
    this.timer = null;
  }

  assert() {
    if (this.stopped || this.suspended) throw new Error('NexusHID 设备会话已暂停');
    this.assertAccess();
    const device = this.getDevice();
    if (!device?.opened) throw new Error('NexusHID 设备已断开');
    return device;
  }

  enqueue(fn) {
    const result = this.queue.then(() => {
      this.assert();
      return fn();
    });
    this.queue = result.catch(() => {});
    return result;
  }

  async exchange(frame, minLen = 2, timeoutMs = COMMAND_TIMEOUT_MS) {
    return this._transfer(frame, minLen, timeoutMs, true);
  }

  async sendWithoutResponse(frame) {
    return this._transfer(frame, 0, COMMAND_TIMEOUT_MS, false);
  }

  _transfer(frame, minLen, timeoutMs, withResponse) {
    requireFrame(frame);
    const device = this.assert();
    return new Promise((resolve, reject) => {
      let settled = false;
      let sent = false;
      const finish = (error, bytes) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (withResponse) device.removeEventListener('inputreport', onReport);
        if (this.cancelRequest === cancel) this.cancelRequest = null;
        if (error) return reject(error);
        try {
          this.assertAccess();
          this.lastTraffic = Date.now();
          if (withResponse) this.afterResponse();
          resolve(bytes);
        } catch (cause) {
          reject(cause);
        }
      };
      const onReport = ({ reportId, data }) => {
        if (reportId !== 0 || data?.byteLength !== FRAME_SIZE || data.byteLength < minLen) return;
        const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        if (bytes[0] === frame[0] && bytes[1] === frame[1]) finish(null, bytes.slice());
      };
      const cancel = () => finish(new Error('NexusHID 设备会话已暂停'));
      const timer = setTimeout(() => {
        const restore = withResponse && sent && frame[0] === 2 && frame[1] === 1 && frame.subarray(2).every(b => b === 0);
        finish(restore ? new FactoryRestoreNoReplyError() : new SessionTimeoutError(timeoutMs));
      }, timeoutMs);
      this.cancelRequest = cancel;
      try {
        if (withResponse) device.addEventListener('inputreport', onReport);
        Promise.resolve(device.sendReport(0, frame)).then(() => {
          sent = true;
          if (!withResponse) finish(null, new Uint8Array());
        }, error => finish(error));
      } catch (error) {
        finish(error);
      }
    });
  }

  async unlock() {
    this.authenticated = false;
    this.stopHeartbeat();
    let lastError;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const request = buildSessionFrame(3);
        const reply = await this.exchange(request, 6);
        this.challengeSeen = true;
        const echoed = sameBytes(reply, request);
        if (!echoed) this.authenticationRequired = true;
        const challenge = new DataView(reply.buffer, reply.byteOffset, reply.byteLength).getUint32(2, true);
        const answer = buildSessionFrame(4, deriveAnswer(challenge));
        const ack = await this.exchange(answer, 3);
        if (echoed && sameBytes(ack, answer)) throw new AuthEchoOnlyError();
        this.authenticationRequired = true;
        if (ack[2] !== 0) throw new AuthenticationError(ack[2]);
        this.assert();
        this.authenticated = true;
        this.startHeartbeat();
        return;
      } catch (error) {
        this.assert();
        if (error instanceof AuthEchoOnlyError) throw error;
        lastError = error;
      }
    }
    throw lastError;
  }

  async heartbeat() {
    try {
      const reply = await this.exchange(buildSessionFrame(5), 4);
      if (reply[2] !== 0 || reply[3] !== 1) throw new Error('NexusHID 认证已失效');
    } catch {
      await this.unlock();
    }
  }

  stopHeartbeat() {
    clearInterval(this.timer);
    this.timer = null;
  }

  startHeartbeat() {
    this.stopHeartbeat();
    if (this.stopped || this.suspended || this.legacy || this.recovery) return;
    const timer = setInterval(() => {
      if (this.heartbeatPending || this.stopped || this.suspended) return;
      this.heartbeatPending = true;
      this.enqueue(() => {
        if (this.timer === timer) return this.authenticated ? this.heartbeat() : this.unlock();
      }).catch(() => {
        this.authenticated = false;
        this.stopHeartbeat();
      }).finally(() => { this.heartbeatPending = false; });
    }, HEARTBEAT_INTERVAL_MS);
    this.timer = timer;
  }

  async send(frames, withResponse = true) {
    const packets = (Array.isArray(frames) ? frames : [frames]).map(frame => {
      requireFrame(frame);
      return new Uint8Array(frame);
    });
    return this.enqueue(async () => {
      if (this.recovery) throw new FirmwareRecoveryError();
      try {
        if (!this.authenticated) await this.unlock();
        else if (Date.now() - this.lastTraffic >= HEARTBEAT_INTERVAL_MS) await this.heartbeat();
        let first;
        for (const packet of packets) {
          const reply = withResponse ? await this.exchange(packet) : await this.sendWithoutResponse(packet);
          if (first === undefined) first = reply;
        }
        return first;
      } catch (error) {
        if (error instanceof FactoryRestoreNoReplyError) {
          this.authenticated = false;
          this.stopHeartbeat();
        } else if (error instanceof SessionTimeoutError) {
          // A fresh authentication serves the next request. This request still timed out.
          try { await this.unlock(); } catch { /* preserve the original command error */ }
        }
        throw error;
      }
    });
  }

  async suspend() {
    this.suspended = true;
    this.stopHeartbeat();
    await this.queue;
    this.authenticated = false;
  }

  resume(restart = true) {
    this.suspended = false;
    if (restart && !this.stopped && !this.legacy && !this.recovery) this.startHeartbeat();
  }

  async stop() {
    this.stopped = true;
    this.stopHeartbeat();
    this.cancelRequest?.();
    await this.queue;
    this.authenticated = false;
  }

  async start(probeDevice) {
    this.stopHeartbeat();
    this.authenticated = this.challengeSeen = this.authenticationRequired = this.legacy = this.recovery = false;
    let sawTraffic = false;
    if (probeDevice) {
      if (!isSessionDevice(this.getDevice())) {
        this.legacy = true;
        return;
      }
      const info = new Uint8Array(FRAME_SIZE);
      info.set([1, 2]);
      try {
        const reply = await this.exchange(info, 17, DEVICE_INFO_TIMEOUT_MS);
        sawTraffic = !sameBytes(info, reply);
        if (reply[16] === 255) {
          this.recovery = true;
          return;
        }
      } catch (error) {
        if (!(error instanceof SessionTimeoutError)) throw error;
      }
    }
    try {
      await this.unlock();
    } catch (error) {
      const noChallenge = !this.challengeSeen && error instanceof SessionTimeoutError;
      const echoOnly = !this.authenticationRequired && error instanceof AuthEchoOnlyError;
      if (!noChallenge && !echoOnly) throw error;
      const probe = new Uint8Array(FRAME_SIZE);
      probe.set([2, 3, 1]);
      try {
        const reply = await this.exchange(probe, 4);
        if (reply[2] !== 1 || reply[3] > 9) throw error;
        this.legacy = true;
      } catch (probeError) {
        this.assert();
        // 官方仅在设备信息有真实应答、旧版配置探测超时或不匹配时判为恢复模式。
        if (!sawTraffic || !(probeError instanceof SessionTimeoutError || probeError === error)) throw probeError;
        this.recovery = true;
      }
    }
  }
}

// DeviceBase is a singleton in SDK 1.0.29, even across different XDKeyboardV2 instances.
const baseOwners = new WeakMap();
const proxyControls = new WeakMap();
const expired = () => new Error('NexusHID 设备会话已失效');
const occupied = () => new Error('上一 NexusHID 设备会话尚未关闭');

function removeSdkListener(device, manager) {
  if (typeof manager?.handleInputReport === 'function') {
    device?.removeEventListener('inputreport', manager.handleInputReport);
  }
}

function restoreMethod(base, key, descriptor) {
  if (descriptor) Object.defineProperty(base, key, descriptor);
  else delete base[key];
}

export function withSparkLinkSession(sdk, assertAccess = () => {}) {
  let current = null;
  let generation = 0;
  let lifecycle = Promise.resolve();

  async function detach() {
    const record = current;
    if (!record) return;
    current = null;
    try {
      await record.session.stop();
    } finally {
      record.restore();
    }
  }

  // Invalidate pending I/O immediately, then serialize raw SDK init/close on this proxy.
  function changeConnection(operation) {
    const version = ++generation;
    const stopping = detach();
    const task = lifecycle.then(async () => {
      await stopping;
      return operation(version);
    });
    lifecycle = task.catch(() => {});
    return task;
  }

  async function init(version, args) {
    if (version !== generation) throw expired();
    const initialBase = sdk.deviceBase;
    // The SDK init installs a new manager even when an existing HID is already open.
    if (initialBase && baseOwners.has(initialBase)) throw occupied();
    const reservation = {};
    if (initialBase) baseOwners.set(initialBase, reservation);
    try {
      const result = await sdk.init(...args);
      const base = sdk.deviceBase;
      const hid = result?.data ?? base?.hidService?.device;
      const manager = base?.hidService?.inputReportManager;
      if (version !== generation) {
        if (result && isSessionDevice(hid)) removeSdkListener(hid, manager);
        throw expired();
      }
      if (!result || !isSessionDevice(hid)) return result;
      if (baseOwners.has(base) && baseOwners.get(base) !== reservation) throw occupied();
      const sendData = base?.sendData;
      const sendDataNoResponse = base?.sendDataNoResponse;
      if (typeof sendData !== 'function' || typeof sendDataNoResponse !== 'function') {
        removeSdkListener(hid, manager);
        throw new Error('SDK 的 NexusHID 通信接口已变更，请更新适配器');
      }
      let token;
      try {
        token = assertAccess();
      } catch (error) {
        removeSdkListener(hid, manager);
        throw error;
      }
      const check = () => {
        if (version !== generation || assertAccess() !== token) throw expired();
      };
      const listeners = new Map();
      function getDevice() {
        const activeDevice = base.hidService?.device ?? hid;
        const activeManager = base.hidService?.inputReportManager;
        if (activeManager) listeners.set(activeManager, activeManager.device ?? activeDevice);
        return activeDevice;
      }
      getDevice();
      const session = new SparkLinkHidSession({
        getDevice,
        assertAccess: check,
        afterResponse: () => {
          const queue = base.hidService?.inputReportManager?.responseQueue;
          if (Array.isArray(queue)) queue.length = 0;
        },
      });
      const descriptors = ['sendData', 'sendDataNoResponse'].map(key => Object.getOwnPropertyDescriptor(base, key));
      const record = {
        session, bypass: 0, needStart: true, starting: null,
        restore() {
          if (baseOwners.get(base) !== record) return;
          restoreMethod(base, 'sendData', descriptors[0]);
          restoreMethod(base, 'sendDataNoResponse', descriptors[1]);
          getDevice();
          for (const [reportManager, device] of listeners) removeSdkListener(device, reportManager);
          listeners.clear();
          baseOwners.delete(base);
        },
      };
      function ensureStarted() {
        if (!record.starting) {
          record.starting = session.enqueue(() => session.start(true)).then(() => {
            check();
            record.needStart = false;
          }).finally(() => { record.starting = null; });
        }
        return record.starting;
      }
      current = record;
      baseOwners.set(base, record);
      try {
        base.sendData = async (frames, timeout) => {
          check();
          if (record.bypass) return sendData.call(base, frames, timeout);
          if (record.needStart) await ensureStarted();
          check();
          if (session.recovery && !(frames?.[0] === 1 && frames?.[1] === 2)) throw new FirmwareRecoveryError();
          if (session.recovery || session.legacy) return sendData.call(base, frames, timeout);
          return session.send(Array.isArray(frames) ? frames : padAuraFrame(frames));
        };
        base.sendDataNoResponse = async frames => {
          check();
          if (record.bypass) return sendDataNoResponse.call(base, frames);
          if (record.needStart) await ensureStarted();
          check();
          if (session.recovery) throw new FirmwareRecoveryError();
          if (session.legacy) await sendDataNoResponse.call(base, frames);
          else await session.send(frames, false);
        };
        await ensureStarted();
        return result;
      } catch (error) {
        if (current === record) await detach();
        throw error;
      }
    } finally {
      if (initialBase && baseOwners.get(initialBase) === reservation) baseOwners.delete(initialBase);
    }
  }

  async function runFirmware(method, args) {
    const record = current;
    if (!record) return method.apply(sdk, args);
    await record.session.suspend();
    if (current !== record) throw expired();
    record.bypass++;
    try {
      return await method.apply(sdk, args);
    } finally {
      if (--record.bypass === 0 && current === record) {
        record.needStart = true;
        record.session.resume(false);
      }
    }
  }

  const proxy = new Proxy(sdk, {
    get(target, key) {
      if (key === 'xshidFirmwareRecovery') return current?.session.recovery === true;
      if (key === 'init') return (...args) => changeConnection(version => init(version, args));
      if (key === 'closeDevice') return (...args) => changeConnection(() => {
        if (baseOwners.has(sdk.deviceBase)) throw occupied();
        return sdk.closeDevice(...args);
      });
      const value = Reflect.get(target, key, target);
      if ((key === 'upgrade' || key === 'appToBoot' || key === 'bootToApp') && typeof value === 'function') {
        return (...args) => runFirmware(value, args);
      }
      return value;
    },
  });
  proxyControls.set(proxy, { get: () => current?.session ?? null, stop: () => changeConnection(() => {}) });
  return proxy;
}

export function getSparkLinkSession(proxy) {
  return proxyControls.get(proxy)?.get() ?? null;
}

export async function stopSparkLinkSession(proxy) {
  await proxyControls.get(proxy)?.stop();
}
