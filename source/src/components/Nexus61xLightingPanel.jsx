import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Lock } from 'lucide-react';
import { keyboardService } from '../services/keyboardService';
import {
  DIRECTION_INDEX, NEXUS61X_LOWER_GRID, Nexus61xLightingError, OPEN_INDEX, REPLY_STATUS,
} from '../constants/nexus61xLighting.mjs';
import { isFirmwareConfigReady } from '../constants/firmwareRecovery.mjs';
import { useToast } from './ToastProvider';

const EXPANDED_KEY = 'sparklink_nexus61x_lighting_expanded';
const UNCONFIRMED = '固件未确认 V1.2 下灯独立配色能力，写入已禁用';
const CHANNELS = ['R', 'G', 'B'];
const INITIAL_BASE = { open: 3, mode: 0, luminance: 75, speed: 50, direction: 0, selectStaticColor: 0 };
const DEFAULT_PALETTE = [[96, 205, 255], [255, 0, 0], [255, 128, 0], [255, 255, 0],
  [0, 255, 0], [0, 255, 255], [0, 0, 255], [128, 0, 255]].map(([R, G, B]) => ({ R, G, B }));
const WHITE = { R: 255, G: 255, B: 255 };
const ERROR_TEXT = {
  NO_DEVICE: '未连接设备', TRANSPORT: '通信失败', NO_REPLY: '设备无应答',
  INVALID_REPLY_LENGTH: '设备应答长度无效',
  INVALID_RW: '读写方向无效', INVALID_SUB: '子功能无效', INVALID_PACKET: '包号无效',
  UNSUPPORTED_SUB: '固件不支持此功能', INVALID_PAYLOAD: '命令数据无效',
  FIRMWARE_V12_UNSUPPORTED: UNCONFIRMED, INVALID_CUSTOM_PACKET: '逐灯颜色数据无效',
};

function describeError(error) {
  if (error instanceof Nexus61xLightingError) {
    if (error.code === 'STATUS_ERROR') {
      const status = error.details?.status;
      return `设备返回状态码 ${status}（${REPLY_STATUS[status] ?? '未知状态码'}）`;
    }
    return ERROR_TEXT[error.code] ?? error.message;
  }
  return error?.message ?? String(error);
}

const fieldClass = 'rounded border border-[var(--border-color)] bg-[var(--bg-secondary)] px-1.5 py-1';
const buttonClass = 'rounded-lg border border-[var(--border-color)] px-2 py-1 hover:border-[var(--primary-color)] disabled:opacity-50 disabled:cursor-not-allowed';
const groupClass = 'flex flex-wrap items-center gap-2 border-t border-[var(--border-color)] py-2';

function colorHex(color) {
  return '#' + CHANNELS.map((key) => color[key].toString(16).padStart(2, '0')).join('');
}

function ColorField({ label, color, onChange }) {
  function change(event) {
    const [R, G, B] = event.target.value.slice(1).match(/../g).map((pair) => parseInt(pair, 16));
    onChange({ R, G, B });
  }
  return (
    <label className="inline-flex items-center gap-1">{label}
      <input type="color" className="w-8 h-6" value={colorHex(color)} onChange={change} />
    </label>
  );
}

function NumberField({ label, value, max, onChange }) {
  return (
    <label>{label} <input className={`${fieldClass} w-16`} type="number" min={0} max={max}
      step={1} value={value} onChange={(e) => onChange(e.target.value === '' ? '' : e.target.valueAsNumber)} /></label>
  );
}

function inRange(value, max) {
  return Number.isInteger(value) && value >= 0 && value <= max;
}

function matches(expected, actual) {
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && expected.length === actual.length && expected.every((item, i) => matches(item, actual[i]));
  }
  return !!actual && Object.entries(expected).every(([key, value]) => actual[key] === value);
}

export function LightingReadback({ state }) {
  const { base, palette, correction, saved, display } = state;
  return <div className="space-y-1 pb-2">
    <p>基础灯效 · 开关 {OPEN_INDEX[base.open]} · 模式 {base.mode} · 亮度 {base.luminance} · 速度 {base.speed} · 方向 {DIRECTION_INDEX[base.direction]} · 静态色 {base.selectStaticColor}</p>
    <p>调色板 · {palette.map(colorHex).join(' · ')}</p>
    <p>颜色校正 · R {correction.R} · G {correction.G} · B {correction.B}</p>
    {[[ '已保存包', saved, false ], [ '显示包', display, true ]].map(([label, packets, showFlag]) => (
      <details key={label}>
        <summary className="cursor-pointer">{label}（{packets.length} 包）</summary>
        {packets.map((packet, i) => <p className="font-mono" key={i}>
          包 {i} · {packet.map((color) => colorHex(color) + (showFlag ? `/${color.flag}` : color.isCustom ? '*' : '')).join(' ')}
        </p>)}
        <p>{showFlag ? '颜色后的数字为设备返回的标志位' : '* 表示已设为自定义颜色'}</p>
      </details>
    ))}
  </div>;
}

export default function Nexus61xLightingPanel({ deviceProfile, readOnly: propReadOnly = false }) {
  const isNexus61x = deviceProfile?.id === 'nexus61x';
  const live = useRef(null);
  const generation = useRef(0);
  const [session, setSession] = useState(null);
  const [readOnly, setReadOnly] = useState(!!keyboardService.readOnly);
  useEffect(() => {
    if (!isNexus61x) return;
    function sync(state) {
      setReadOnly(!!state.readOnly);
      const ready = isFirmwareConfigReady(keyboardService.getFirmwareState());
      const profile = state.profile ?? keyboardService.deviceProfile;
      const device = state.connected && ready && profile?.id === 'nexus61x' ? state.device : null;
      if ((live.current?.device ?? null) === device) return;
      live.current = device ? { device, key: ++generation.current } : null;
      setSession(live.current);
    }
    const unsubscribe = keyboardService.subscribe(sync);
    sync(keyboardService);
    return () => { unsubscribe(); live.current = null; };
  }, [isNexus61x]);

  const isCurrent = useCallback(() => isNexus61x && !!session && live.current === session && keyboardService.connected
    && keyboardService.device === session.device && isFirmwareConfigReady(keyboardService.getFirmwareState()), [isNexus61x, session]);
  if (!isNexus61x) return null;
  // 新连接重新建立草稿、回读和忙碌状态。旧操作的 finally 不影响新会话。
  return <LightingSession key={session?.key ?? 'offline'} session={session} isCurrent={isCurrent}
    isReadOnly={propReadOnly || readOnly || !!keyboardService.readOnly} />;
}

function LightingSession({ session, isCurrent, isReadOnly }) {
  const { addToast } = useToast();
  const [expanded, setExpanded] = useState(() => {
    try { return localStorage.getItem(EXPANDED_KEY) === '1'; } catch { return false; }
  });
  const [probe, setProbe] = useState(null);
  const [snapshot, setSnapshot] = useState(null);
  const [base, setBase] = useState(INITIAL_BASE);
  const [palette, setPalette] = useState(DEFAULT_PALETTE);
  const [correction, setCorrection] = useState(WHITE);
  const [upper, setUpper] = useState(WHITE);
  const [lower, setLower] = useState(WHITE);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);

  // 分开回读能力和实际开关；关着的 V1.2 设备也能开启异色。
  const refreshStatus = useCallback(async (current, knownCapabilities) => {
    if (!current()) return null;
    let capabilities = null;
    let enabled = null;
    let bottomSync = null;
    let error = null;
    try {
      capabilities = knownCapabilities === undefined ? await keyboardService.getNexus61xLightingCapabilities() : knownCapabilities;
      if (!current()) return null;
      if (capabilities?.version === 2) {
        const result = await keyboardService.getNexus61xDualColorState();
        if (typeof result?.enabled !== 'boolean') throw new Error('设备未返回双灯异色开关状态');
        enabled = result.enabled;
      }
      if (!current()) return null;
      // 底灯同步主键盘（真机验证）：开启时底灯带实时镜像主键盘灯色，关闭时显示底灯带自身的灯效。
      const sync = await keyboardService.getNexus61xBottomSync();
      if (typeof sync?.enabled !== 'boolean') throw new Error('设备未返回底灯同步状态');
      bottomSync = sync.enabled;
    } catch (cause) { error = describeError(cause); }
    if (!current()) return null;
    const status = { capabilities, enabled, bottomSync, error };
    setProbe(status);
    return status;
  }, []);

  useEffect(() => {
    let active = true;
    refreshStatus(() => active && isCurrent());
    return () => { active = false; };
  }, [isCurrent, refreshStatus]);

  const caps = probe?.capabilities;
  const canRead = isCurrent() && !!probe && !busy;
  const canWrite = canRead && !isReadOnly && caps?.version === 2;
  // 只有开关与组合应用可从关闭状态开始；普通下灯写入不隐式开启异色。
  const canWriteLower = canWrite && caps.dualColorEnabled === true && probe.enabled === true;
  const modeMax = (caps?.effects ?? 21) - 1;
  const validBase = inRange(base.mode, modeMax) && inRange(base.open, 3) && inRange(base.direction, 1) &&
    inRange(base.speed, 100) && inRange(base.luminance, 100) && inRange(base.selectStaticColor, 7);

  function toggleExpanded() {
    try { localStorage.setItem(EXPANDED_KEY, expanded ? '0' : '1'); } catch {}
    setExpanded(!expanded);
  }

  async function run(label, writing, action) {
    if (pending.current || !canRead || !isCurrent() || (writing && (!canWrite || keyboardService.readOnly))) return;
    pending.current = true;
    setBusy(true);
    try {
      const message = await action();
      if (isCurrent() && message) addToast({ type: 'success', message: `${label}：${message}` });
    } catch (error) {
      if (isCurrent()) addToast({ type: 'warning', message: `${label}：${describeError(error)}` });
    } finally {
      pending.current = false;
      if (isCurrent()) setBusy(false);
    }
  }

  function readState() {
    return run('读取下灯状态', false, async () => {
      setSnapshot(null);
      const state = await keyboardService.getLowerLightingState();
      if (!isCurrent()) return;
      if (!state) {
        await refreshStatus(isCurrent);
        throw new Error('未能读全下灯状态，请重试');
      }
      setSnapshot(state);
      setBase(state.base);
      setPalette(state.palette);
      setCorrection(state.correction);
      await refreshStatus(isCurrent, state.capabilities);
      return '已读取';
    });
  }

  function transfer({ label, value, read, write, update, valid = true }, writing) {
    if (writing && (!canWriteLower || !valid)) return;
    return run(label, writing, async () => {
      if (writing) {
        setSnapshot(null);
        const result = await write(value);
        if (result !== true && result?.ok !== true) throw new Error('服务未确认写入');
      }
      if (!isCurrent()) return;
      const actual = await read();
      if (!isCurrent()) return;
      if (!actual) throw new Error('设备无有效回读');
      update(actual);
      if (writing && !matches(value, actual)) throw new Error('回读与写入值不一致');
      return writing ? '写入并回读一致' : '已读取';
    });
  }

  function actions(setting) {
    return <>
      <button type="button" className={buttonClass} disabled={!canRead} onClick={() => transfer(setting, false)}>读取</button>
      <button type="button" className={buttonClass} disabled={!canWriteLower || setting.valid === false}
        onClick={() => transfer(setting, true)}>写入并校验</button>
    </>;
  }

  function toggleDualColor() {
    if (typeof probe?.enabled !== 'boolean') return;
    const enabled = !probe.enabled;
    return run('切换双灯异色', true, async () => {
      setSnapshot(null);
      let result;
      let status;
      try { result = await keyboardService.setNexus61xDualColorEnabled(enabled); }
      finally { status = await refreshStatus(isCurrent); }
      if (isCurrent() && (result?.enabled !== enabled || status?.enabled !== enabled)) throw new Error('开关回读与请求不一致');
      return enabled ? '已开启' : '已关闭';
    });
  }

  function toggleBottomSync() {
    if (typeof probe?.bottomSync !== 'boolean') return;
    const enabled = !probe.bottomSync;
    return run('切换底灯同步', true, async () => {
      let result;
      let status;
      try { result = await keyboardService.setNexus61xBottomSyncEnabled(enabled); }
      finally { status = await refreshStatus(isCurrent); }
      if (isCurrent() && (result?.enabled !== enabled || status?.bottomSync !== enabled)) throw new Error('开关回读与请求不一致');
      return enabled ? '底灯带已跟随主键盘' : '底灯带已改用自身灯效';
    });
  }

  function applySolid() {
    return run('应用上下灯位颜色', true, async () => {
      setSnapshot(null);
      let result;
      let status;
      try {
        result = await keyboardService.applyNexus61xDualColorSolid({ upperColor: upper, lowerColor: lower, enableDualColor: true });
      } finally { status = await refreshStatus(isCurrent); }
      if (!isCurrent()) return;
      if (result?.dualColorEnabled !== true || result.lowerPackets !== NEXUS61X_LOWER_GRID.packets || result.upper !== true) {
        throw new Error('未确认上下灯位均已应用，请重新读取');
      }
      if (status?.enabled !== true) throw new Error('颜色已发送，双灯异色开关状态未确认');
      return '上下灯位颜色已应用';
    });
  }

  let statusText = '正在读取双灯状态…';
  if (!session) statusText = keyboardService.connected ? '配置读取已暂停，写入已禁用' : '未连接设备，写入已禁用';
  else if (probe && caps?.version !== 2) statusText = UNCONFIRMED;
  else if (probe) statusText = probe.enabled == null ? '双灯异色开关状态未知' : `双灯异色已${probe.enabled ? '开启' : '关闭'}`;

  return (
    <section className="shrink-0 max-h-[48%] overflow-y-auto rounded-xl border border-[var(--border-color)] bg-[var(--bg-secondary)] text-xs text-[var(--text-secondary)]">
      <button type="button" aria-expanded={expanded} onClick={toggleExpanded}
        className="flex w-full items-center gap-2 px-3 py-2 text-left">
        <strong>NEXUS61X 双灯</strong><span>{statusText}</span>
        {isReadOnly && <span className="inline-flex items-center gap-1 rounded bg-amber-500/10 px-1.5 text-amber-600"><Lock size={12} />只读模式，写入已禁用</span>}
        {expanded ? <ChevronUp size={14} className="ml-auto" /> : <ChevronDown size={14} className="ml-auto" />}
      </button>
      {expanded && <div className="px-3 pb-1">
        {caps && <p>协议版本 {caps.version} · 下灯网格 {caps.rows}×{caps.cols}={caps.slots} · 灯效 {caps.effects} 种</p>}
        {probe?.error && <p className="text-amber-600">{probe.error}</p>}
        <div className={groupClass}>
          <label className="inline-flex items-center gap-1"><input type="checkbox" role="switch" checked={probe?.enabled === true}
            disabled={!canWrite || typeof probe?.enabled !== 'boolean'} onChange={toggleDualColor} />双灯异色</label>
          <label className="inline-flex items-center gap-1" title="开启：底灯带实时显示主键盘的灯色；关闭：底灯带显示自身灯效">
            <input type="checkbox" role="switch" checked={probe?.bottomSync === true}
              disabled={!canWrite || typeof probe?.bottomSync !== 'boolean'} onChange={toggleBottomSync} />底灯同步主键盘</label>
          <button type="button" className={buttonClass} disabled={!canRead} onClick={readState}>读取下灯状态</button>
        </div>
        {canWrite && !canWriteLower && <p>开启并确认双灯异色后，可单独写入下灯参数。</p>}
        {snapshot && <LightingReadback state={snapshot} />}
        <fieldset className={groupClass} disabled={busy}>
          <legend className="font-semibold">下灯基础灯效</legend>
          <label>开关 <select className={fieldClass} value={base.open} onChange={(e) => setBase({ ...base, open: Number(e.target.value) })}>
            {OPEN_INDEX.map((name, i) => <option key={name} value={i}>{name}</option>)}
          </select></label>
          <NumberField label="模式" max={modeMax} value={base.mode} onChange={(mode) => setBase({ ...base, mode })} />
          <NumberField label="亮度" max={100} value={base.luminance} onChange={(luminance) => setBase({ ...base, luminance })} />
          <NumberField label="速度" max={100} value={base.speed} onChange={(speed) => setBase({ ...base, speed })} />
          <label>方向 <select className={fieldClass} value={base.direction} onChange={(e) => setBase({ ...base, direction: Number(e.target.value) })}>
            {DIRECTION_INDEX.map((name, i) => <option key={name} value={i}>{name}</option>)}
          </select></label>
          <NumberField label="静态色" max={7} value={base.selectStaticColor} onChange={(selectStaticColor) => setBase({ ...base, selectStaticColor })} />
          {actions({ label: '下灯基础灯效', value: base, update: setBase, valid: validBase,
            read: () => keyboardService.getLowerLightingBase(), write: (value) => keyboardService.setLowerLightingBase(value) })}
        </fieldset>
        <fieldset className={groupClass} disabled={busy}>
          <legend className="font-semibold">下灯调色板</legend>
          {palette.map((color, i) => <ColorField key={i} label={`色 ${i}`} color={color}
            onChange={(next) => setPalette(palette.map((item, index) => index === i ? next : item))} />)}
          {actions({ label: '下灯调色板', value: palette, update: setPalette,
            read: () => keyboardService.getLowerLightingPalette(), write: (value) => keyboardService.setLowerLightingPalette(value) })}
        </fieldset>
        <fieldset className={groupClass} disabled={busy}>
          <legend className="font-semibold">下灯颜色校正</legend>
          {CHANNELS.map((key) => <NumberField key={key} label={key} max={255} value={correction[key]}
            onChange={(value) => setCorrection({ ...correction, [key]: value })} />)}
          {actions({ label: '下灯颜色校正', value: correction, update: setCorrection, valid: CHANNELS.every((key) => inRange(correction[key], 255)),
            read: () => keyboardService.getLowerLightingCorrection(), write: (value) => keyboardService.setLowerLightingCorrection(value) })}
        </fieldset>
        <fieldset className={groupClass} disabled={busy}>
          <legend className="font-semibold">上下灯位独立单色</legend>
          <ColorField label="上灯位颜色" color={upper} onChange={setUpper} />
          <ColorField label="下灯位颜色" color={lower} onChange={setLower} />
          <button type="button" className={buttonClass} disabled={!canWrite} onClick={applySolid}>应用上下灯位颜色</button>
          <p>当前为全局纯色，按设备的灯位地址写入，五排按键全部覆盖。底灯同步开启时，底灯带会跟随上灯位颜色。</p>
        </fieldset>
      </div>}
    </section>
  );
}
