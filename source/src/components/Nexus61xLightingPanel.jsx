import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Lock } from 'lucide-react';
import { keyboardService } from '../services/keyboardService';
import {
  DIRECTION_INDEX, NEXUS61X_LOWER_GRID, Nexus61xLightingError, OPEN_INDEX, REPLY_STATUS,
} from '../constants/nexus61xLighting.mjs';
import { isFirmwareConfigReady } from '../constants/firmwareRecovery.mjs';
import { useToast } from './ToastProvider';

const EXPANDED_KEY = 'sparklink_nexus61x_lighting_expanded';
const UNCONFIRMED = '固件未确认 V1.2 下灯独立配色能力，写入已禁用';
const { rows, cols } = NEXUS61X_LOWER_GRID;
const CHANNELS = ['R', 'G', 'B'];
const INITIAL_BASE = { open: 3, mode: 0, luminance: 75, speed: 50, direction: 0, selectStaticColor: 0 };
const WHITE = { R: 255, G: 255, B: 255 };
const ERROR_TEXT = {
  NO_DEVICE: '未连接设备', TRANSPORT: '通信失败', NO_REPLY: '设备无应答',
  INVALID_REPLY_LENGTH: '设备应答长度无效', REPLY_MISMATCH: '设备应答与请求不一致',
  INVALID_LAMP: '灯位无效', INVALID_SUB: '子功能无效', INVALID_PACKET: '包号无效',
  UNSUPPORTED_SUB: '固件不支持此功能', INVALID_PAYLOAD: '命令数据无效',
  FIRMWARE_V12_UNSUPPORTED: UNCONFIRMED, INVALID_CUSTOM_PACKET: '逐灯颜色数据无效',
};

function describeError(error) {
  if (error instanceof Nexus61xLightingError) {
    if (error.code === 'STATUS_ERROR') {
      const status = error.details?.status;
      return `设备返回状态码 ${status}（${REPLY_STATUS[status] ?? '未知状态码'}）`;
    }
    // INVALID_BASE / PALETTE / CORRECTION 的 message 已包含具体字段及范围。
    return ERROR_TEXT[error.code] ?? error.message;
  }
  return error?.message ?? String(error);
}

const fieldClass = 'rounded border border-[var(--border-color)] bg-[var(--bg-secondary)] px-1.5 py-1';
const buttonClass = 'rounded-lg border border-[var(--border-color)] px-2 py-1 hover:border-[var(--primary-color)] disabled:opacity-50 disabled:cursor-not-allowed';
const groupClass = 'flex flex-wrap items-center gap-2 border-t border-[var(--border-color)] py-2';

function ColorField({ label, color, onChange }) {
  const hex = '#' + CHANNELS.map((key) => color[key].toString(16).padStart(2, '0')).join('');
  function change(event) {
    const [R, G, B] = event.target.value.slice(1).match(/../g).map((pair) => parseInt(pair, 16));
    onChange({ R, G, B });
  }
  return (
    <label className="inline-flex items-center gap-1">{label}
      <input type="color" className="w-8 h-6" value={hex} onChange={change} />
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

// 按写入字段逐项比较，矩阵和调色板还必须长度一致。
function matches(expected, actual) {
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && expected.length === actual.length && expected.every((item, i) => matches(item, actual[i]));
  }
  if (typeof expected === 'object') {
    return !!actual && Object.entries(expected).every(([key, value]) => actual[key] === value);
  }
  return expected === actual;
}

// 将异步结果绑定到本次设备连接，重连同一把键盘也要重新确认能力。
function useLightingConnection(isNexus61x) {
  const live = useRef(null);
  const [session, setSession] = useState(null);
  const [probe, setProbe] = useState(null);
  const [readOnly, setReadOnly] = useState(!!keyboardService.readOnly);
  useEffect(() => {
    if (!isNexus61x) return;
    function sync(state) {
      setReadOnly(!!state.readOnly);
      const ready = isFirmwareConfigReady(keyboardService.getFirmwareState());
      const device = state.connected && ready ? state.device : null;
      if ((live.current?.device ?? null) === device) return;
      live.current = device ? { device } : null;
      setSession(live.current);
    }
    const unsubscribe = keyboardService.subscribe(sync);
    sync(keyboardService);
    return () => { unsubscribe(); live.current = null; };
  }, [isNexus61x]);

  useEffect(() => {
    if (!session || live.current !== session || !isFirmwareConfigReady(keyboardService.getFirmwareState())) return;
    let active = true;
    async function probeDevice() {
      try {
        const capabilities = await keyboardService.getNexus61xLightingCapabilities();
        if (active && live.current === session) setProbe({ session, capabilities });
      } catch (error) {
        if (active && live.current === session) setProbe({ session, error: describeError(error) });
      }
    }
    probeDevice();
    return () => { active = false; };
  }, [session, live]);

  function isCurrent() {
    return isNexus61x && !!session && live.current === session && keyboardService.connected && keyboardService.device === session.device
      && isFirmwareConfigReady(keyboardService.getFirmwareState());
  }
  return { session, isCurrent, probe: probe?.session === session ? probe : null, readOnly };
}

export default function Nexus61xLightingPanel({ deviceProfile, readOnly: propReadOnly = false }) {
  const { addToast } = useToast();
  const isNexus61x = deviceProfile?.id === 'nexus61x';
  const { session, isCurrent, probe, readOnly } = useLightingConnection(isNexus61x);
  const [expanded, setExpanded] = useState(() => {
    try { return localStorage.getItem(EXPANDED_KEY) === '1'; } catch { return false; }
  });
  const [base, setBase] = useState(INITIAL_BASE);
  const [palette, setPalette] = useState(() => Array(8).fill(WHITE));
  const [correction, setCorrection] = useState(WHITE);
  const [upper, setUpper] = useState(WHITE);
  const [lower, setLower] = useState(WHITE);
  const [busy, setBusy] = useState(false);
  if (!isNexus61x) return null;

  const caps = probe?.capabilities;
  const isReadOnly = propReadOnly || readOnly || keyboardService.readOnly;
  const canRead = isCurrent() && !!probe && !busy;
  const canWrite = canRead && !isReadOnly && caps?.dualColorEnabled === true;
  const modeMax = (caps?.effects ?? 20) - 1;
  // setLowerLightingBase 目前使用编码器默认的 20 个模式。
  const unsupportedMode = caps?.effects === 21 && base.mode === 20;
  const validBase = !unsupportedMode && inRange(base.mode, modeMax) && inRange(base.open, 3) &&
    inRange(base.direction, 1) && inRange(base.speed, 100) && inRange(base.luminance, 100) && inRange(base.selectStaticColor, 7);

  function toggleExpanded() {
    try { localStorage.setItem(EXPANDED_KEY, expanded ? '0' : '1'); } catch {}
    setExpanded(!expanded);
  }

  async function transfer({ label, value, read, write, update, valid = true, savedOnly = false }, writing) {
    if (!canRead || !isCurrent() || (writing && (!canWrite || keyboardService.readOnly || !valid))) return;
    setBusy(true);
    let sent = false;
    try {
      if (writing) {
        const result = await write(value);
        if (result !== true && result?.ok !== true) throw new Error('服务未确认写入');
        sent = true;
      }
      if (!isCurrent()) return;
      const actual = await read();
      if (!isCurrent()) return;
      if (!actual) throw new Error('设备无有效回读');
      if (writing && !matches(value, actual)) throw new Error(savedOnly ? '保存区颜色与发送值不同，实时灯色未确认' : '回读与写入值不一致');
      update?.(actual);
      const resultText = savedOnly ? '保存区 84 格一致，实时灯色需真机确认' : writing ? '写入并回读一致' : '已读取';
      addToast({ type: savedOnly ? 'info' : 'success', message: `${label}：${resultText}` });
    } catch (error) {
      if (isCurrent()) addToast({ type: 'warning', message: `${label}${sent ? '已发送，校验失败' : writing ? '写入失败' : '读取失败'}：${describeError(error)}` });
    } finally {
      setBusy(false);
    }
  }

  function actions(setting) {
    return <>
      <button type="button" className={buttonClass} disabled={!canRead} onClick={() => transfer(setting, false)}>读取</button>
      <button type="button" className={buttonClass} disabled={!canWrite || setting.valid === false}
        onClick={() => transfer(setting, true)}>写入并校验</button>
    </>;
  }

  function applySolid(isUpper) {
    const color = isUpper ? upper : lower;
    const data = Array.from({ length: rows }, () => Array.from({ length: cols }, () => ({ ...color, isCustom: true })));
    return transfer({
      label: isUpper ? '上灯位' : '下灯位', value: data, savedOnly: !isUpper,
      write: isUpper ? (matrix) => keyboardService.setNexus61xUpperCustomLighting(matrix)
        : (matrix) => keyboardService.setNexus61xLowerCustomLightingDirectDrive(matrix, { rows, cols }),
      read: async () => {
        if (isUpper) return keyboardService.getLightingCustom('Keyboard', rows, cols);
        // DirectDrive 没有实时显示回读。只比对下灯 saved 的 6 包，不借用上灯矩阵。
        const saved = [];
        for (let packet = 0; packet < rows; packet++) {
          if (!isCurrent()) return null;
          const row = await keyboardService.getLowerLightingSaved(packet);
          if (!row) return null;
          saved.push(row);
        }
        return saved;
      },
    }, true);
  }

  return (
    <section className="shrink-0 max-h-[48%] overflow-y-auto rounded-xl border border-[var(--border-color)] bg-[var(--bg-secondary)] text-xs text-[var(--text-secondary)]">
      <button type="button" aria-expanded={expanded} onClick={toggleExpanded}
        className="flex w-full items-center gap-2 px-3 py-2 text-left">
        <strong>NEXUS61X 双灯</strong>
        <span>{!session ? (keyboardService.connected ? '配置读取已暂停' : '未连接设备') : !probe ? '正在探测下灯能力…' : caps?.dualColorEnabled === true ? '独立配色已启用' : UNCONFIRMED}</span>
        {isReadOnly && <span title="只读模式下写入已禁用" className="inline-flex items-center gap-1 rounded bg-amber-500/10 px-1.5 text-amber-600"><Lock size={12} />只读模式</span>}
        {expanded ? <ChevronUp size={14} className="ml-auto" /> : <ChevronDown size={14} className="ml-auto" />}
      </button>
      {expanded && <div className="px-3 pb-1">
        {caps && <p>协议版本 {caps.version} · 独立配色 {String(caps.dualColorEnabled)} · 下灯网格 {caps.rows}×{caps.cols}={caps.slots} · 灯效 {caps.effects} 种</p>}
        {probe?.error && <p className="text-amber-600">{probe.error}</p>}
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
          {unsupportedMode && <span className="text-amber-600">当前服务支持读取模式 20，写入范围为 0–19。</span>}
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
          <button type="button" aria-label="应用上灯位颜色" className={buttonClass} disabled={!canWrite} onClick={() => applySolid(true)}>应用</button>
          <ColorField label="下灯位颜色" color={lower} onChange={setLower} />
          <button type="button" aria-label="应用下灯位颜色" className={buttonClass} disabled={!canWrite} onClick={() => applySolid(false)}>应用</button>
          <p>当前为全局纯色；逐键映射需真机回读后再细化</p>
        </fieldset>
      </div>}
    </section>
  );
}
