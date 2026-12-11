import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Check, ChevronDown, ChevronUp, Lock, RotateCcw, ShieldCheck, Trash2, Upload } from 'lucide-react';
import { useToast } from './ToastProvider';
import { isFirmwareConfigReady } from '../constants/firmwareRecovery.mjs';
import { keyboardService } from '../services/keyboardService';
import {
  Nexus61xSocdV2Error,
  createNexus61XSocdV2Client,
  resolveNexus61xHidKeyCode,
  sameNexus61xSocdV2KeySet,
} from '../services/nexus61xSocdV2.mjs';
import { NEXUS61X_SOCD_V2_BEHAVIORS, NEXUS61X_SOCD_V2_MIN_FIRMWARE } from '../constants/nexus61x.mjs';

/**
 * NEXUS61X-only SOCD V2 (three-key group) panel, mounted at the top of the
 * "高级键 → SOCD" editor page.
 *
 * Props:
 *   deviceProfile   profile of the connected keyboard (renders only for id 'nexus61x')
 *   hardwareInfo    { appVersion, ... } as read by App.jsx (firmware gate input)
 *   layout          rows of { id, label, row, col } (the active visual layout)
 *   findHwCoords    (id) => { row, col } | null  (App.jsx coordinate probe; last resort)
 *   hwKeyCoords     real device matrix map id → { row, col } (authoritative when present)
 *   lastKeyClick    { keyId, char, time } emitted by the shared keyboard above
 *   deviceScopeKey  localStorage scope for the draft
 *   onSlotFocusChange  optional (focused: boolean) => void; called whenever a V2 slot gains/loses
 *                     focus and with `false` on unmount, so the parent can stop its own
 *                     (V1) slot handling from consuming the same keyboard click
 *
 * Every write is triggered only by an explicit button; nothing is ever sent
 * automatically. Write/clear are refused in read-only mode (service-level too).
 */
const SLOT_NAMES = ['A', 'B', 'C'];
const BEHAVIOR_OPTIONS = [
  { id: 'last-input', label: '最后输入优先级', desc: '最后激活的按键覆盖之前的按键' },
  { id: 'first-priority', label: '绝对优先级（A 键优先）', desc: 'A 键始终优先于 B / C' },
  { id: 'second-priority', label: '绝对优先级（B 键优先）', desc: 'B 键始终优先于 A / C' },
  { id: 'neutral', label: '相抵消', desc: '同时按下时互相抵消' },
];
const BEHAVIOR_LABELS = Object.fromEntries(BEHAVIOR_OPTIONS.map((option) => [option.id, option.label]));
const CODE_TEXT = {
  NO_DEVICE: '未连接设备',
  NOT_NEXUS61X: '当前设备不是 NEXUS61X',
  FIRMWARE_UNSUPPORTED: '固件不满足 SOCD V2 要求（需 ≥ 0.0.6.0）',
  READ_ONLY: '只读模式，已拒绝写入',
  INVALID_BINDING: '三键参数无效',
  INVALID_KEY: '按键坐标无效',
  NO_REPLY: '设备无应答（超时）',
  REPLY_MISMATCH: '应答与请求不一致',
  UNSUPPORTED_RECORD: '设备返回了不支持的 SOCD V2 记录',
  TRANSPORT: '通信失败',
  CLEAR_FAILED: '清除失败',
};
const STEP_TEXT = {
  gate: '门控',
  validate: '参数校验',
  write: '写入记录',
  commit: '提交校验',
  'rollback-clear': '回滚清除',
  read: '读取',
  clear: '清除',
  readback: '回读',
};
const COORD_SOURCE_TEXT = { matrix: '真机矩阵', device: '设备回读', layout: '配列', probe: '探针' };

function toCoords(value) {
  if (!value || typeof value !== 'object') return null;
  const row = Number(value.row);
  const col = Number(value.col);
  if (!Number.isInteger(row) || !Number.isInteger(col) || row < 0 || row > 255 || col < 0 || col > 255) return null;
  return { row, col };
}

function describeError(err) {
  if (!(err instanceof Nexus61xSocdV2Error)) return err?.message || String(err ?? '未知错误');
  const step = err.step ? STEP_TEXT[err.step] ?? err.step : null;
  if (err.code === 'WRITE_FAILED') {
    const key = err.details?.key;
    const keyText = key ? `${key.id ?? ''} (R${key.row}C${key.col})` : '';
    const reason = CODE_TEXT[err.details?.underlyingCode] ?? err.details?.underlyingCode ?? '失败';
    return `写入失败于「${STEP_TEXT[err.details?.failedStep] ?? err.details?.failedStep}」${keyText}：${reason}`;
  }
  return `${CODE_TEXT[err.code] ?? err.code}${step ? `（${step}）` : ''}`;
}

function formatMismatch(item) {
  const show = (value) => (value && typeof value === 'object' ? `R${value.row}C${value.col}` : String(value));
  return `${item.id} · ${item.field}：期望 ${show(item.expected)}，实际 ${show(item.actual)}`;
}

function loadDraft(scopeKey) {
  try {
    const raw = localStorage.getItem(`sparklink_nexus61x_socd_v2_${scopeKey || 'default'}`);
    if (!raw) return null;
    const draft = JSON.parse(raw);
    if (!draft || !Array.isArray(draft.slots)) return null;
    return draft;
  } catch {
    return null;
  }
}

function saveDraft(scopeKey, draft) {
  try {
    localStorage.setItem(`sparklink_nexus61x_socd_v2_${scopeKey || 'default'}`, JSON.stringify(draft));
  } catch {}
}

export default function NexusSocdV2Panel({
  deviceProfile = null,
  hardwareInfo = null,
  layout = [],
  findHwCoords = null,
  hwKeyCoords = null,
  lastKeyClick = null,
  deviceScopeKey = 'default',
  onSlotFocusChange = null,
}) {
  const { addToast } = useToast();
  const isNexus61x = deviceProfile?.id === 'nexus61x';
  const initialDraftRef = useRef(undefined);
  if (initialDraftRef.current === undefined) initialDraftRef.current = loadDraft(deviceScopeKey);
  const initialDraft = initialDraftRef.current;

  const [expanded, setExpanded] = useState(() => {
    try { return localStorage.getItem('sparklink_nexus61x_socd_v2_expanded') !== '0'; } catch { return true; }
  });
  const [connected, setConnected] = useState(!!keyboardService.connected);
  const [serviceTick, setServiceTick] = useState(0);
  const [readOnly, setReadOnly] = useState(!!keyboardService.readOnly);
  const [firmwareVersion, setFirmwareVersion] = useState(null);
  const [slots, setSlots] = useState(() => initialDraft?.slots ?? [null, null, null]);
  const [activeSlot, setActiveSlot] = useState(null);
  const [behavior, setBehavior] = useState(() => initialDraft?.behavior ?? 'last-input');
  const [delayText, setDelayText] = useState(() => String(initialDraft?.delay ?? 0));
  const [busy, setBusy] = useState(null);
  const [status, setStatus] = useState(null);
  const [readback, setReadback] = useState(null);
  const [deviceGroup, setDeviceGroup] = useState(null);
  const lastClickRef = useRef(lastKeyClick?.time ?? 0);

  // ── layout / coordinate helpers ──
  const layoutKeys = useMemo(() => (Array.isArray(layout) ? layout.flat() : []).filter(Boolean), [layout]);
  const keyIndexById = useMemo(() => new Map(layoutKeys.map((key) => [key.id, key])), [layoutKeys]);
  const keyIndexByCoords = useMemo(() => {
    const map = new Map();
    for (const key of layoutKeys) {
      const coords = toCoords(key);
      if (coords && !map.has(`${coords.row}:${coords.col}`)) map.set(`${coords.row}:${coords.col}`, key);
    }
    return map;
  }, [layoutKeys]);
  const keyIndexByLabel = useMemo(() => {
    const map = new Map();
    for (const key of layoutKeys) {
      const label = String(key.label ?? '').toUpperCase();
      if (label && !map.has(label)) map.set(label, key);
    }
    return map;
  }, [layoutKeys]);

  const resolveSlot = useCallback((keyId) => {
    const layoutKey = keyIndexById.get(keyId);
    if (!layoutKey) return null;
    // Real device matrix first, then the layout's own (official 61X fallback) coordinates,
    // then App.jsx's probe whose hard-coded 64-key fallbacks do not match a 61X.
    const fromMatrix = toCoords(hwKeyCoords?.[keyId]);
    const fromLayout = toCoords(layoutKey);
    let fromProbe = null;
    if (typeof findHwCoords === 'function') {
      try { fromProbe = toCoords(findHwCoords(keyId)); } catch { fromProbe = null; }
    }
    const coords = fromMatrix ?? fromLayout ?? fromProbe;
    if (!coords) return null;
    const keycode = resolveNexus61xHidKeyCode(layoutKey);
    return {
      id: keyId,
      label: layoutKey.label || keyId,
      row: coords.row,
      col: coords.col,
      keycode: keycode ?? 0,
      keycodeKnown: keycode !== null,
      coordSource: fromMatrix ? 'matrix' : fromLayout ? 'layout' : 'probe',
    };
  }, [keyIndexById, hwKeyCoords, findHwCoords]);

  const device = keyboardService.device;
  const firmwareState = keyboardService.getFirmwareState();
  const configReady = connected && isFirmwareConfigReady(firmwareState);
  const appVersion = firmwareState?.appVersion ?? hardwareInfo?.appVersion ?? keyboardService.deviceInfo?.appVersion
    ?? (firmwareVersion?.device === device ? firmwareVersion.appVersion : null);

  const client = useMemo(() => {
    if (!isNexus61x || !configReady) return null;
    return createNexus61XSocdV2Client({
      send: async (packet, _parseResult, timeout) => {
        // 一次三键操作可能发送多包；每次都核对会话，避免切换设备后继续发送。
        if (keyboardService.device !== device || !isFirmwareConfigReady(keyboardService.getFirmwareState())) {
          throw new Error('设备配置接口不可用');
        }
        const sdk = keyboardService.sdk;
        if (!sdk || typeof sdk.sendCustomProtocol !== 'function') {
          throw new Error('键盘 SDK 未就绪（设备未连接）');
        }
        return timeout === undefined ? sdk.sendCustomProtocol(packet) : sdk.sendCustomProtocol(packet, undefined, timeout);
      },
      getDevice: () => keyboardService.device,
      getAppVersion: () => appVersion,
      assertWritable: () => keyboardService.assertWritable?.(),
      resolveKeyId: (row, col) => keyIndexByCoords.get(`${row}:${col}`)?.id ?? null,
    });
  }, [isNexus61x, configReady, device, appVersion, keyIndexByCoords]);

  const gate = useMemo(() => (client ? client.getGateState() : null), [client, serviceTick]);
  const isReadOnly = readOnly || !!keyboardService.readOnly;

  // ── service subscription: connection + read-only state ──
  useEffect(() => {
    if (!isNexus61x) return undefined;
    const apply = (state) => {
      if (!state) return;
      if ('connected' in state) setConnected(!!state.connected);
      setReadOnly(!!(state.readOnly ?? keyboardService.readOnly));
      setServiceTick((tick) => tick + 1);
    };
    apply({ connected: keyboardService.connected });
    const unsubscribe = keyboardService.subscribe?.(apply);
    return () => { unsubscribe?.(); };
  }, [isNexus61x]);

  // Firmware version fallback: read it ourselves when App has not (read-only query, no device write).
  useEffect(() => {
    if (!isNexus61x || !configReady || appVersion) return undefined;
    let cancelled = false;
    const current = () => !cancelled && keyboardService.device === device && isFirmwareConfigReady(keyboardService.getFirmwareState());
    const applyVersion = (info) => {
      if (current() && info?.appVersion) setFirmwareVersion({ device, appVersion: info.appVersion });
    };
    keyboardService.getHardwareInfo?.()
      .then(async (info) => {
        applyVersion(info);
        // getHardwareInfo() may return a cached record without appVersion; ask the SDK directly (read-only).
        if (current() && !info?.appVersion && typeof keyboardService.sdk?.getDevicesInfo === 'function') {
          applyVersion(await keyboardService.sdk.getDevicesInfo());
        }
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [isNexus61x, configReady, device, appVersion]);

  // Persist the draft (slots / behavior / delay) per device scope.
  useEffect(() => {
    if (!isNexus61x) return;
    saveDraft(deviceScopeKey, { slots, behavior, delay: delayText });
  }, [isNexus61x, deviceScopeKey, slots, behavior, delayText]);

  const assignToSlot = useCallback((index, keyId) => {
    const resolved = resolveSlot(keyId);
    if (!resolved) {
      addToast({ message: `无法解析按键 [${keyId}] 的行列坐标`, type: 'warning' });
      return;
    }
    const clash = slots.findIndex((slot, slotIndex) => slotIndex !== index && slot && (slot.id === resolved.id || (slot.row === resolved.row && slot.col === resolved.col)));
    if (clash !== -1) {
      addToast({ message: `SOCD V2 三键必须互不相同：[${resolved.label}] 已在槽位 ${SLOT_NAMES[clash]}`, type: 'warning' });
      return;
    }
    setSlots((prev) => {
      const next = prev.slice();
      next[index] = resolved;
      return next;
    });
    setActiveSlot(null);
    setReadback(null);
  }, [resolveSlot, slots, addToast]);

  // Shared keyboard above: a click fills the focused V2 slot (never anything else).
  useEffect(() => {
    if (!isNexus61x || activeSlot === null || !lastKeyClick?.keyId) return;
    const time = Number(lastKeyClick.time ?? 0);
    if (time <= lastClickRef.current) return;
    lastClickRef.current = time;
    const keyId = keyIndexById.has(lastKeyClick.keyId)
      ? lastKeyClick.keyId
      : keyIndexByLabel.get(String(lastKeyClick.char ?? '').toUpperCase())?.id ?? null;
    if (!keyId) {
      addToast({ message: `按键 [${lastKeyClick.char || lastKeyClick.keyId}] 不在当前配列中`, type: 'warning' });
      return;
    }
    assignToSlot(activeSlot, keyId);
    addToast({ message: `SOCD V2 槽位 ${SLOT_NAMES[activeSlot]} ← ${lastKeyClick.char || keyId}`, type: 'info' });
  }, [isNexus61x, lastKeyClick, activeSlot, keyIndexById, keyIndexByLabel, assignToSlot, addToast]);

  const focusSlot = (index) => {
    const next = activeSlot === index ? null : index;
    if (next !== null) lastClickRef.current = Number(lastKeyClick?.time ?? 0);
    setActiveSlot(next);
  };

  // Tell the parent (AdvancedTab) whether a V2 slot currently has focus, so that the parent's own
  // [lastVirtualKeyClick] effect stops pouring the very same click into the V1 SOCD/RS/... slots.
  // The parent stores this in a ref (never state), so its effect deps stay [lastVirtualKeyClick].
  // ⚠ Effect order within one commit: React runs passive effects children-first. When a key click
  //   arrives, the [lastKeyClick] effect above (this panel) consumes it first; only afterwards does
  //   the parent's effect run and read ref === true → return. activeSlot is cleared *inside* our
  //   effect, so the re-render that reports focused=false lands strictly after the parent skipped.
  // The cleanup reports false: an unmounted panel (deviceProfile.id !== 'nexus61x', another
  // advanced tab, or the editor page closed) can never leave the parent's ref stuck at true.
  const slotFocused = isNexus61x && activeSlot !== null;
  const onSlotFocusChangeRef = useRef(onSlotFocusChange);
  useEffect(() => {
    onSlotFocusChangeRef.current = onSlotFocusChange;
  });
  useEffect(() => {
    onSlotFocusChangeRef.current?.(slotFocused);
    return () => {
      onSlotFocusChangeRef.current?.(false);
    };
  }, [slotFocused]);

  // ── validation ──
  const delay = Number.parseInt(delayText, 10);
  const delayValid = delayText.trim() !== '' && Number.isInteger(delay) && delay >= 0 && delay <= 65535;
  const missingSlots = slots.map((slot, index) => (slot ? null : SLOT_NAMES[index])).filter(Boolean);
  const duplicateIndex = slots.findIndex((slot, index) => slot && slots.some((other, otherIndex) => otherIndex < index && other && (other.id === slot.id || (other.row === slot.row && other.col === slot.col))));
  const unknownKeycodeSlots = slots.map((slot, index) => (slot && !slot.keycodeKnown ? SLOT_NAMES[index] : null)).filter(Boolean);
  const bindingValid = missingSlots.length === 0 && duplicateIndex === -1 && delayValid && NEXUS61X_SOCD_V2_BEHAVIORS.includes(behavior);
  const binding = bindingValid
    ? { sourceKeys: slots.map(({ id, row, col, keycode }) => ({ id, row, col, keycode })), behavior, delay }
    : null;
  let validationMessage = '';
  if (missingSlots.length) validationMessage = `请为槽位 ${missingSlots.join(' / ')} 选择按键`;
  else if (duplicateIndex !== -1) validationMessage = `槽位 ${SLOT_NAMES[duplicateIndex]} 与其他槽位按键重复`;
  else if (!delayValid) validationMessage = '延迟必须是 0–65535 的整数（ms）';

  const canWrite = !!client && !!gate?.ok && !isReadOnly && !!binding && !busy;
  const canClear = !!client && !!gate?.ok && !isReadOnly && slots.some(Boolean) && !busy;
  const readStart = slots[0] ?? slots.find(Boolean) ?? null;
  const canRead = !!client && !!gate?.identityOk && !!readStart && !busy;

  const writeHint = !gate?.ok
    ? gateStatusText(gate).text
    : isReadOnly ? '只读模式下不可写入' : !binding ? validationMessage : '';

  // ── actions (explicit buttons only) ──
  const handleRead = async () => {
    if (!canRead) return;
    setBusy('read');
    setReadback(null);
    setStatus({ type: 'info', text: `正在读取 [${readStart.label}] 的 SOCD V2 记录…` });
    try {
      const group = await client.read(readStart);
      if (!group) {
        setDeviceGroup(null);
        setStatus({ type: 'warn', text: `按键 [${readStart.label}] 不是 SOCD V2 组内键（未设置）` });
        return;
      }
      setSlots(group.keys.map((key) => {
        const layoutKey = keyIndexById.get(key.id);
        return {
          id: key.id,
          label: layoutKey?.label || key.id,
          row: key.row,
          col: key.col,
          keycode: key.keycode,
          keycodeKnown: true,
          coordSource: 'device',
        };
      }));
      setBehavior(group.behavior);
      setDelayText(String(group.delay));
      setDeviceGroup({
        sourceKeys: group.keys.map(({ id, row, col, keycode }) => ({ id, row, col, keycode })),
        behavior: group.behavior,
        delay: group.delay,
      });
      const labels = group.keys.map((key) => keyIndexById.get(key.id)?.label || key.id).join(' / ');
      const priority = group.priorityIndex === null ? '' : `，优先键 ${group.keys[group.priorityIndex].id}`;
      setStatus({ type: 'ok', text: `已读取三键组：${labels} · ${BEHAVIOR_LABELS[group.behavior] || group.mode}${priority} · ${group.delay}ms` });
      addToast({ message: 'SOCD V2 三键组读取成功', type: 'success' });
    } catch (err) {
      setStatus({ type: 'error', text: `读取失败：${describeError(err)}`, error: err });
      addToast({ message: `SOCD V2 读取失败：${describeError(err)}`, type: 'warning' });
    } finally {
      setBusy(null);
    }
  };

  const handleWrite = async () => {
    if (!binding) {
      setStatus({ type: 'warn', text: validationMessage });
      addToast({ message: validationMessage, type: 'warning' });
      return;
    }
    if (!gate?.ok || isReadOnly) {
      setStatus({ type: 'warn', text: writeHint });
      return;
    }
    setBusy('write');
    setReadback(null);
    setStatus({ type: 'info', text: '正在写入 3 条记录并提交校验…' });
    const previous = deviceGroup && sameNexus61xSocdV2KeySet(deviceGroup, binding) ? deviceGroup : null;
    try {
      const result = await client.write(binding, { readback: true, previous });
      setDeviceGroup(binding);
      if (result.readback?.ok) {
        setStatus({ type: 'ok', text: '写入成功：3 条记录 + 3 条提交校验通过，回读一致' });
        addToast({ message: 'SOCD V2 写入成功，回读一致', type: 'success' });
      } else if (result.readback?.mismatches?.length) {
        setReadback(result.readback);
        setStatus({ type: 'warn', text: `写入与提交校验通过，但回读不一致（${result.readback.mismatches.length} 处）` });
        addToast({ message: 'SOCD V2 已写入，但回读不一致，请检查', type: 'warning' });
      } else {
        const reason = result.readback?.error ? describeError(result.readback.error) : '未知错误';
        setStatus({ type: 'warn', text: `写入与提交校验通过，但回读失败：${reason}`, error: result.readback?.error ?? null });
        addToast({ message: `SOCD V2 已写入，回读失败：${reason}`, type: 'warning' });
      }
    } catch (err) {
      const rollback = err?.details?.rollback;
      const clearedOk = rollback?.cleared?.filter((item) => item.ok).length ?? 0;
      let text = describeError(err);
      if (rollback) {
        text += `；已回滚：清除 ${clearedOk}/${rollback.cleared.length} 键`;
        if (rollback.restore) text += rollback.restore.ok ? '，并重放旧绑定' : '，重放旧绑定失败';
      }
      setDeviceGroup(null);
      setStatus({ type: 'error', text, error: err });
      addToast({ message: text, type: 'warning' });
    } finally {
      setBusy(null);
    }
  };

  const handleClear = async () => {
    const targets = slots.filter(Boolean).map(({ id, row, col }) => ({ id, row, col }));
    if (targets.length === 0) {
      setStatus({ type: 'warn', text: '没有可清除的按键' });
      return;
    }
    if (!gate?.ok || isReadOnly) {
      setStatus({ type: 'warn', text: writeHint });
      return;
    }
    setBusy('clear');
    setReadback(null);
    setStatus({ type: 'info', text: `正在清除 ${targets.length} 个键的 SOCD V2 记录…` });
    try {
      await client.clearGroup(targets);
      setDeviceGroup(null);
      setStatus({ type: 'ok', text: `已清除 ${targets.length} 个键的 SOCD V2 记录` });
      addToast({ message: 'SOCD V2 清除成功', type: 'success' });
    } catch (err) {
      const results = err?.details?.results ?? [];
      const okCount = results.filter((item) => item.ok).length;
      const failed = results.filter((item) => !item.ok).map((item) => item.key?.id ?? '?').join(', ');
      setStatus({ type: 'error', text: `${describeError(err)}（成功 ${okCount}/${results.length}${failed ? `，失败：${failed}` : ''}）`, error: err });
      addToast({ message: `SOCD V2 清除失败：${failed || describeError(err)}`, type: 'warning' });
    } finally {
      setBusy(null);
    }
  };

  const toggleExpanded = () => {
    const next = !expanded;
    try { localStorage.setItem('sparklink_nexus61x_socd_v2_expanded', next ? '1' : '0'); } catch {}
    setExpanded(next);
  };

  if (!isNexus61x) return null;

  const gateView = connected && !configReady ? { type: 'muted', text: '配置读取已暂停' } : gateStatusText(gate);
  const statusTone = {
    info: 'text-zinc-500 dark:text-zinc-400',
    ok: 'text-emerald-600 dark:text-emerald-400',
    warn: 'text-amber-600 dark:text-amber-400',
    error: 'text-red-600 dark:text-red-400',
  }[status?.type] ?? 'text-zinc-500 dark:text-zinc-400';

  return (
    <div className="rounded-xl border border-zinc-200 dark:border-zinc-700 bg-[#f8f9fa] dark:bg-zinc-800/80 text-zinc-800 dark:text-zinc-100 shadow-2xs select-none">
      {/* Header: always visible, toggles the body */}
      <button
        type="button"
        onClick={toggleExpanded}
        className="w-full flex items-center gap-2 px-2.5 py-1.5 text-left cursor-pointer"
        title={expanded ? '收起 SOCD V2 面板' : '展开 SOCD V2 面板'}
      >
        <span className="px-1.5 py-0.5 rounded-[4px] bg-[#0052ef] text-white font-mono font-bold text-[10px] shadow-2xs">SOCD V2</span>
        <span className="text-xs font-bold">NEXUS61X 三键组</span>
        <span className={`flex items-center gap-1 text-[10.5px] px-1.5 py-0.5 rounded-md ${
          gateView.type === 'ok' ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-600 dark:text-emerald-400'
            : gateView.type === 'error' ? 'bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400'
              : 'bg-zinc-200/70 dark:bg-zinc-700/70 text-zinc-500 dark:text-zinc-400'
        }`}>
          {gateView.type === 'ok' ? <ShieldCheck className="w-3 h-3" /> : gateView.type === 'error' ? <AlertTriangle className="w-3 h-3" /> : null}
          {gateView.text}
        </span>
        {isReadOnly && (
          <span className="flex items-center gap-1 text-[10.5px] px-1.5 py-0.5 rounded-md bg-amber-50 dark:bg-amber-950/40 text-amber-600 dark:text-amber-400" title="只读模式：写入/清除已禁用，读取仍可用">
            <Lock className="w-3 h-3" />
            只读模式
          </span>
        )}
        <span className="ml-auto text-[10.5px] text-zinc-400">{expanded ? '收起' : '展开'}</span>
        {expanded ? <ChevronUp className="w-3.5 h-3.5 text-zinc-400" /> : <ChevronDown className="w-3.5 h-3.5 text-zinc-400" />}
      </button>

      {expanded && (
        <div className="px-2.5 pb-2 pt-1.5 border-t border-zinc-200 dark:border-zinc-700 space-y-2">
          {/* Three key slots */}
          <div className="grid grid-cols-3 gap-2">
            {slots.map((slot, index) => {
              const isActive = activeSlot === index;
              return (
                <div key={SLOT_NAMES[index]} className="flex flex-col gap-1 min-w-0">
                  <button
                    type="button"
                    data-slot-id={`socd_v2_${SLOT_NAMES[index].toLowerCase()}`}
                    onClick={() => focusSlot(index)}
                    className={`h-12 rounded-xl border-2 flex flex-col items-center justify-center px-1 transition-all cursor-pointer ${
                      isActive
                        ? 'border-[#0052ef] ring-3 ring-[#0052ef]/20 bg-blue-50/80 dark:bg-blue-900/30 text-[#0052ef] dark:text-blue-300 scale-[1.02]'
                        : slot
                          ? 'border-slate-300 dark:border-zinc-600 bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 hover:border-[#0052ef]'
                          : 'border-dashed border-slate-300 dark:border-zinc-600 bg-[#f4f5f7] dark:bg-zinc-800/50 text-zinc-400 hover:border-[#0052ef]'
                    }`}
                    title={isActive ? '已聚焦：点击上方键盘选键，或用下方下拉框' : '点击聚焦后可从上方键盘选键'}
                  >
                    <span className="text-[10px] text-zinc-400 leading-none">槽位 {SLOT_NAMES[index]}</span>
                    <span className={`font-mono font-bold text-sm leading-tight ${slot ? '' : 'font-normal text-zinc-400'}`}>
                      {slot ? slot.label : '选择按键'}
                    </span>
                    <span className="text-[9.5px] text-zinc-400 font-mono leading-none">
                      {slot ? `R${slot.row}C${slot.col} · 0x${slot.keycode.toString(16).padStart(4, '0').toUpperCase()} · ${COORD_SOURCE_TEXT[slot.coordSource] ?? ''}` : '—'}
                    </span>
                  </button>
                  <select
                    value={slot?.id ?? ''}
                    onChange={(event) => { if (event.target.value) assignToSlot(index, event.target.value); }}
                    className={`h-6 w-full rounded-lg border text-[10.5px] px-1 bg-white dark:bg-zinc-800 text-zinc-700 dark:text-zinc-200 cursor-pointer ${
                      isActive ? 'border-[#0052ef]' : 'border-zinc-200 dark:border-zinc-700'
                    }`}
                    title="直接选择按键（三键必须互不相同）"
                  >
                    <option value="">选择按键…</option>
                    {slot && !keyIndexById.has(slot.id) && (
                      <option value={slot.id}>{`${slot.id} (R${slot.row}C${slot.col})`}</option>
                    )}
                    {layoutKeys.map((key) => (
                      <option key={key.id} value={key.id}>
                        {key.label || key.id}{` (${key.id})`}
                      </option>
                    ))}
                  </select>
                </div>
              );
            })}
          </div>
          {unknownKeycodeSlots.length > 0 && (
            <div className="flex items-center gap-1 text-[10.5px] text-amber-600 dark:text-amber-400">
              <AlertTriangle className="w-3 h-3 shrink-0" />
              槽位 {unknownKeycodeSlots.join(' / ')} 无 USB HID keycode（如 Fn），将写入 0x0000
            </div>
          )}

          {/* Behavior + delay + actions */}
          <div className="flex items-center gap-2 flex-wrap">
            <select
              value={behavior}
              onChange={(event) => { setBehavior(event.target.value); setReadback(null); }}
              className="flex-1 min-w-[150px] h-7 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-[11px] px-1.5 text-zinc-700 dark:text-zinc-200 cursor-pointer"
              title="SOCD V2 行为"
            >
              {BEHAVIOR_OPTIONS.map((option) => (
                <option key={option.id} value={option.id} title={option.desc}>{option.label}</option>
              ))}
            </select>
            <label className="flex items-center gap-1 text-[11px] text-zinc-600 dark:text-zinc-300">
              延迟
              <input
                type="number"
                min={0}
                max={65535}
                step={1}
                value={delayText}
                onChange={(event) => { setDelayText(event.target.value); setReadback(null); }}
                className={`h-7 w-[76px] rounded-lg border bg-white dark:bg-zinc-800 px-1.5 text-[11px] font-mono text-zinc-800 dark:text-zinc-100 ${
                  delayValid ? 'border-zinc-200 dark:border-zinc-700' : 'border-red-400'
                }`}
              />
              ms
            </label>
            <button
              type="button"
              onClick={handleRead}
              disabled={!canRead}
              className={`h-7 px-2.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-[11px] font-medium flex items-center gap-1 transition-colors ${
                canRead ? 'text-zinc-700 dark:text-zinc-200 hover:border-[#0052ef] hover:text-[#0052ef] cursor-pointer' : 'text-zinc-400 cursor-not-allowed opacity-60'
              }`}
              title={gate?.identityOk ? `读取槽位 A 按键所属的三键组（不写入设备）` : gateView.text}
            >
              <RotateCcw className={`w-3 h-3 ${busy === 'read' ? 'animate-spin' : ''}`} />
              读取
            </button>
            <button
              type="button"
              onClick={handleWrite}
              disabled={!canWrite}
              className={`h-7 px-2.5 rounded-lg text-[11px] font-semibold flex items-center gap-1 transition-colors ${
                canWrite
                  ? 'bg-[#0052ef] text-white hover:opacity-90 cursor-pointer shadow-2xs'
                  : isReadOnly
                    ? 'bg-zinc-200 dark:bg-zinc-700 text-zinc-500 cursor-not-allowed'
                    : 'bg-[#0052ef]/40 text-white cursor-not-allowed'
              }`}
              title={canWrite ? '写入 3 条记录 → 3 条提交校验 → 回读比对（不调用参数保存）' : (writeHint || '处理中…')}
            >
              <Upload className="w-3 h-3" />
              {busy === 'write' ? '写入中…' : '写入并校验'}
            </button>
            <button
              type="button"
              onClick={handleClear}
              disabled={!canClear}
              className={`h-7 px-2.5 rounded-lg border text-[11px] font-medium flex items-center gap-1 transition-colors ${
                canClear
                  ? 'border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 hover:bg-red-100 cursor-pointer'
                  : 'border-zinc-200 dark:border-zinc-700 text-zinc-400 cursor-not-allowed opacity-60'
              }`}
              title={canClear ? '对当前三键各发一次清除（不调用参数保存）' : (writeHint || '没有可清除的按键')}
            >
              <Trash2 className="w-3 h-3" />
              {busy === 'clear' ? '清除中…' : '清除该组'}
            </button>
          </div>

          {/* Status + read-back */}
          {(status || readback) && (
            <div className="rounded-lg bg-white dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-700 px-2 py-1.5 space-y-1">
              {status && (
                <div className={`text-[11px] leading-snug flex items-start gap-1 ${statusTone}`}>
                  {status.type === 'ok' && <Check className="w-3.5 h-3.5 mt-px shrink-0" />}
                  {status.type === 'warn' && <AlertTriangle className="w-3.5 h-3.5 mt-px shrink-0" />}
                  <span className="flex-1">{status.text}</span>
                </div>
              )}
              {readback && (
                <div className="text-[10.5px] text-amber-600 dark:text-amber-400 space-y-0.5">
                  <div className="font-semibold flex items-center gap-1"><AlertTriangle className="w-3 h-3" />回读不一致：</div>
                  {readback.mismatches.slice(0, 6).map((item, index) => (
                    <div key={index} className="font-mono pl-4">{formatMismatch(item)}</div>
                  ))}
                  {readback.mismatches.length > 6 && <div className="pl-4">…另有 {readback.mismatches.length - 6} 处</div>}
                </div>
              )}
              {status?.error?.message && (
                <details className="text-[10px] text-zinc-400">
                  <summary className="cursor-pointer">技术详情</summary>
                  <div className="font-mono break-all mt-0.5">{status.error.message}</div>
                  {status.error.code && <div className="font-mono">code={status.error.code} step={status.error.step ?? '-'}</div>}
                </details>
              )}
            </div>
          )}

          <p className="text-[10px] text-zinc-400 leading-snug">
            三键必须互不相同；写入 = 3 条记录 + 3 条提交校验 + 回读比对，按官方流程不调用参数保存，失败时自动对三键清除回滚（有旧绑定则重放）。读取不会写入设备。
          </p>
        </div>
      )}
    </div>
  );
}

function gateStatusText(gate) {
  if (!gate || gate.reason === 'NO_DEVICE') return { type: 'muted', text: '未连接设备' };
  if (gate.reason === 'NOT_NEXUS61X') return { type: 'error', text: '当前设备不是 NEXUS61X' };
  if (gate.reason === 'FIRMWARE_UNKNOWN') {
    return { type: 'error', text: gate.appVersion ? `固件版本「${gate.appVersion}」无法识别` : '未读取到固件版本' };
  }
  if (gate.reason === 'FIRMWARE_UNSUPPORTED') {
    return { type: 'error', text: `固件 ${gate.appVersion} 不支持（需 ≥ ${NEXUS61X_SOCD_V2_MIN_FIRMWARE}）` };
  }
  return { type: 'ok', text: `固件 ${gate.appVersion} · 支持 SOCD V2` };
}
