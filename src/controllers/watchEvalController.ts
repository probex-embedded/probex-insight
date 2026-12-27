// SPDX-License-Identifier: BSD-3-Clause
import { evaluateCExpression, type EvalResult } from '../engine/expressionEvaluator';
import { encodeField, localBytes, ramRange } from '../engine/inspection';
import {
  localHover,
  unavailableMessage,
  watchedHover,
  type HoverValue,
} from '../engine/sourceInspection';
import {
  scopeChannelRejection,
  scopeChannelTypes,
  sizedType,
  stoppedWatches,
  watchPath,
  watchSpan,
  widthOf,
} from '../engine/watchTypes';
import { webDebug } from '../engine/webDebug';
import { useI18nStore, workspaceNotice } from '../i18n';
import { telemetryBus } from '../services/telemetryBus';
import { dispatchPopoutRpc } from '../services/windowSync';
import { useDebugStore, useFirmwareStore, useSessionStore, useUiStore } from '../stores';
import type {
  ElfSymbol,
  LiveLocalVariable,
  StackFrame,
  WatchChildField,
  WatchValueType,
} from '../types/debugger';
import { dockController } from '../workbench/dockController';
import { encodeWatchValueBytes } from './debugShared';
import { jumpToAddress, writeBytes, writeRegister } from './memoryRegisterController';
import { checkWatchRate, reportScopeWarning } from './scopeSampling';

export function watchedSpans(live = false) {
  const elf = useFirmwareStore.getState().elf;
  const chip = useSessionStore.getState().selectedChipId;
  const watches = telemetryBus.snapshotCache.getSnapshot().watchVariables;
  const stopped = live
    ? stoppedWatches(watches, chip, elf, telemetryBus.probexClient?.getActiveCoreIndex())
    : undefined;
  const ranges = watches
    .flatMap((w) => {
      if (stopped?.has(w.id)) return [];
      const layout = w.typeName && elf.dwarfTypes?.[w.typeName];
      const size = layout && layout.fields ? Math.min(64, layout.byteSize) : widthOf(w.type);
      const span = watchSpan(w.address, size);
      return span.length <= 64 && ramRange(chip, span.address, span.length) ? [span] : [];
    })
    .sort((a, b) => a.address - b.address);
  const spans: typeof ranges = [];
  for (const range of ranges) {
    const last = spans.at(-1);
    const length = last && range.address + range.length - last.address;
    if (last && length && range.address <= last.address + last.length && length <= 64)
      last.length = Math.max(last.length, length);
    else spans.push(range);
  }
  return spans.slice(0, 10);
}

function unavailableLocal(frame: StackFrame | undefined, name: string): HoverValue | undefined {
  const local = frame?.unavailableLocals?.find((v) => v.name === name);
  if (!local) return;
  const message = workspaceNotice(
    useI18nStore.getState().locale,
    unavailableMessage[local.reason]
  );
  return {
    ok: false,
    unavailable: true,
    typeName: local.typeName,
    value: NaN,
    isFloat: false,
    formatted: message,
    error: message,
    hex: '',
    watchType: 'u32',
  };
}

export async function evaluateExpression(expr: string): Promise<EvalResult> {
  const { elf, offlineCrashDump } = useFirmwareStore.getState();
  const { status, snapshot, hardwareMemorySlice, selectedFrame, hardwareCallStack } =
    useDebugStore.getState();
  if (!offlineCrashDump && status === 'halted') {
    const frame = selectedFrame ?? hardwareCallStack?.[0];
    const local = unavailableLocal(frame, expr.trim()) ?? (frame && localHover(frame, expr.trim()));
    if (local) return local;
  }
  const displayedRegisters = offlineCrashDump
    ? offlineCrashDump.bundle.registers
    : status === 'uncertain' || status === 'running'
      ? []
      : snapshot.registers;
  const displayedMemoryRegions = offlineCrashDump
    ? offlineCrashDump.memoryRegions
    : hardwareMemorySlice
      ? [hardwareMemorySlice, ...snapshot.memoryRegions]
      : snapshot.memoryRegions;

  const c = telemetryBus.probexClient;
  if (c?.nativeSession && elf.nativeImageId && !offlineCrashDump) {
    try {
      const value = await c.evaluate(elf.nativeImageId, snapshot.pc, expr);
      const now = useDebugStore.getState();
      if (
        now.snapshot.cycle !== snapshot.cycle ||
        now.status !== status ||
        c !== telemetryBus.probexClient ||
        elf !== useFirmwareStore.getState().elf
      )
        throw Error('调试现场已改变');
      return value;
    } catch (e) {
      return {
        ok: false,
        error: String(e),
        value: NaN,
        isFloat: false,
        formatted: '—',
        hex: '',
        watchType: 'u32',
      };
    }
  }
  if (
    elf.wasmImageId &&
    !offlineCrashDump &&
    status === 'halted' &&
    elf.header.architecture !== 'ARM_CORTEX_M'
  ) {
    const registers = new Map(displayedRegisters.map((r) => [r.name, r.value >>> 0]));
    const regs = Array.from({ length: 32 }, (_, i) => registers.get('x' + i));
    if (regs.every((v) => v !== undefined)) {
      const result = await webDebug<EvalResult | null>(elf.wasmImageId, 'evaluate', {
        expr,
        regs: [...regs, snapshot.pc],
        memory: displayedMemoryRegions.map((r) => [r.baseAddr, Array.from(r.data)]),
      }).catch(() => null);
      if (
        result &&
        useDebugStore.getState().snapshot === snapshot &&
        useDebugStore.getState().status === status &&
        elf === useFirmwareStore.getState().elf
      )
        return result;
    }
  }
  return evaluateCExpression(expr, {
    elf,
    registers: displayedRegisters,
    memoryRegions: displayedMemoryRegions,
    readByte: offlineCrashDump ? undefined : (a) => telemetryBus.snapshotCache.readByte(a),
  });
}

export async function evaluateHoverToken(token: string): Promise<HoverValue | null> {
  const { elf, offlineCrashDump } = useFirmwareStore.getState();
  const locale = useI18nStore.getState().locale;
  if (offlineCrashDump) {
    const result = await evaluateExpression(token);
    return result.ok ? result : null;
  }
  const { snapshot, hardwareCallStack, selectedFrame, status } = useDebugStore.getState();
  if (status !== 'halted' || telemetryBus.executingStep || telemetryBus.controlPending) return null;
  const frame = selectedFrame ?? hardwareCallStack?.[0];
  const root = token.split(/\.|->|\[/, 1)[0]!;
  const missing = unavailableLocal(frame, root);
  if (missing) return missing;
  const vars = elf.dwarfVariables ?? [];
  if (
    frame &&
    (frame.locals?.some((v) => v.name === root) ||
      vars.some(
        (v) => v.scope === 'local' && v.subprogramName === frame.functionName && v.name === root
      ))
  ) {
    return localHover(frame, token);
  }
  const globals = vars.filter(
    (v) => v.scope === 'global' && v.name === root && v.address !== undefined
  );
  const decl = globals[0]!;
  if (globals.some((v) => v.address !== decl.address)) return null;
  const chip = useSessionStore.getState().selectedChipId;
  const resolved = watchPath(elf, token);
  const canPin = (address: number, type: WatchValueType) =>
    ramRange(chip, address, widthOf(type)) &&
    !snapshot.watchVariables.some((w) => w.address === address && w.name === token);
  const aggregate = decl && (decl.array || elf.dwarfTypes?.[decl.typeName]?.fields?.length);
  const globalLabel = workspaceNotice(locale, '全局变量');
  const byteUnit = workspaceNotice(locale, '字节');
  if (decl && aggregate && root === token) {
    return {
      ok: true,
      value: decl.address!,
      isFloat: false,
      typeName: decl.typeName,
      address: decl.address,
      formatted: decl.byteSize + ' ' + byteUnit,
      hex: '',
      watchType: 'u32',
      origin: globalLabel,
      pin: canPin(decl.address!, 'u32')
        ? { name: root, address: decl.address!, type: 'u32' }
        : undefined,
    };
  }
  const direct =
    resolved &&
    snapshot.watchVariables.find((w) => w.name === token && w.address === resolved.address);
  const parent =
    decl && snapshot.watchVariables.find((w) => w.name === root && w.address === decl.address);
  const cached =
    (direct && watchedHover(direct, '')) ||
    (parent &&
      token.startsWith(root + '.') &&
      watchedHover(parent, token.slice(root.length + 1)));
  if (cached)
    return {
      ...cached,
      pin: resolved && canPin(resolved.address, resolved.type) ? resolved : undefined,
    };
  if (selectedFrame || (!decl && token !== root) || (token.includes('[') && !resolved))
    return null;
  if (
    !decl &&
    elf.nativeImageId &&
    !snapshot.registers.some((r) => r.name === token || r.alias === token)
  )
    return null;
  const result = await evaluateExpression(token);
  if (!result.ok || result.typeName === 'code') return null;
  const { address, watchType } = result;
  const size = result.byteSize ?? (token === root ? decl?.byteSize : undefined);
  const type = resolved?.type ?? sizedType(watchType, size);
  if (!type || (resolved && resolved.address !== address)) return null;
  const pin =
    address !== undefined && size && canPin(address, type)
      ? { name: token, address, type }
      : undefined;
  return { ...result, origin: decl ? globalLabel : undefined, pin };
}

/** Resolves the channel in the window that owns the active ELF and sampler. */
export function addScopeChannel(input: string, type: WatchValueType): string | null {
  if (typeof input !== 'string' || !scopeChannelTypes.some((candidate) => candidate === type))
    return '请填写有效变量名或与采样类型对齐的地址';
  const { selectedChipId, activeCoreIndex, probexSession } = useSessionStore.getState();
  if (probexSession?.streaming || telemetryBus.probexClient?.getActiveStreamTag() != null)
    return '请先停止采集再添加通道';
  const { elf } = useFirmwareStore.getState();
  const name = input.trim();
  const sym = elf.symbols.find((s) => s.name === name);
  const address =
    sym?.value ??
    elf.dwarfVariables?.find((v) => v.name === name && !v.array)?.address ??
    (/^(0x)?[0-9a-f]{1,8}$/i.test(name) ? parseInt(name, 16) : NaN);
  const typeName = elf.dwarfVariables?.find(
    (v) => v.name === name && v.address === address
  )?.typeName;
  const rejection = scopeChannelRejection(
    selectedChipId,
    elf,
    activeCoreIndex,
    name,
    address,
    type,
    typeName
  );
  if (rejection) return rejection;
  useDebugStore
    .getState()
    .setSnapshot(telemetryBus.snapshotCache.addWatchVariable(name, address, type));
  // The scope panel displays the new limit beside the rate selector.
  reportScopeWarning(null);
  return null;
}

export function addWatchSymbol(sym: ElfSymbol): void {
  if (
    dispatchPopoutRpc({
      op: 'addWatchSymbol',
      index: sym.index,
      name: sym.name,
      address: sym.value,
    })
  )
    return;
  const decl = useFirmwareStore
    .getState()
    .elf.dwarfVariables?.find((v) => v.name === sym.name && v.address === sym.value);
  const type: WatchValueType =
    watchPath(useFirmwareStore.getState().elf, sym.name)?.type ??
    (decl?.typeName.includes('*')
      ? 'hex32'
      : decl?.typeName === 'float'
        ? 'f32'
        : /^(int32_t|int|long int)$/.test(decl?.typeName ?? '')
          ? 'i32'
          : 'u32');
  const next = telemetryBus.snapshotCache.addWatchVariable(sym.name, sym.value >>> 0, type);
  useDebugStore.getState().setSnapshot(next);
  checkWatchRate();
  useUiStore.getState().setBottomTab('watch');
}

export function addEvaluatedWatch(
  name: string,
  addr: number,
  type: WatchValueType,
  initial?: number
): void {
  if (dispatchPopoutRpc({ op: 'addEvaluatedWatch', name, addr: addr >>> 0, type, initial })) return;
  const resolved = watchPath(useFirmwareStore.getState().elf, name);
  if (resolved?.address === addr) type = resolved.type;
  const next = telemetryBus.snapshotCache.addWatchVariable(name, addr >>> 0, type, initial);
  useUiStore.setState({ showLocals: false });
  useDebugStore.getState().setSnapshot(next);
  checkWatchRate();
  useUiStore.getState().setBottomTab('watch');
}

export function selectStackFrame(frame: StackFrame) {
  const state = useDebugStore.getState();
  if (!state.hardwareCallStack?.includes(frame)) {
    if (!state.hardwareCallStack) jumpToAddress(frame.address);
    return;
  }
  const { level, sp, address } = frame;
  if (
    dispatchPopoutRpc({
      op: 'selectFrame',
      cycle: state.snapshot.cycle,
      frame: { level, sp, address },
    })
  )
    return;
  useDebugStore.setState({
    selectedFrame: frame.level ? frame : null,
    focusAddress: frame.address,
    followPc: true,
  });
  dockController.openOrFocusPanel('code-disasm');
}

export function toggleLiveRunningWatch() {
  if (dispatchPopoutRpc({ op: 'toggleLiveRunningWatch' })) return;
  useDebugStore.getState().toggleLiveRunningWatch();
  checkWatchRate();
}

export function toggleHaltOnly(id: string) {
  if (dispatchPopoutRpc({ op: 'toggleHaltOnly', id })) return;
  const client = telemetryBus.probexClient;
  if (!client || useFirmwareStore.getState().offlineCrashDump) return;
  if (client.getSession()?.streaming || telemetryBus.backgroundPaused) {
    useUiStore.getState().setErrorBanner('请在采集或调试操作结束后切换读取方式');
    return;
  }
  const dbg = useDebugStore.getState();
  dbg.setSnapshot(telemetryBus.snapshotCache.toggleHaltOnly(id, dbg.status !== 'halted'));
  checkWatchRate();
}

export function toggleWatchPlot(id: string): void {
  if (dispatchPopoutRpc({ op: 'toggleWatchPlot', id })) return;
  useDebugStore.getState().setSnapshot(telemetryBus.snapshotCache.toggleWatchPlot(id));
  checkWatchRate();
}

export function changeWatchType(id: string, type: WatchValueType, layout?: string): void {
  if (dispatchPopoutRpc({ op: 'changeWatchType', id, type, layout })) return;
  useDebugStore
    .getState()
    .setSnapshot(telemetryBus.snapshotCache.changeWatchType(id, type, layout));
  checkWatchRate();
}

export function editWatchField(id: string, field: WatchChildField, text: string) {
  const bytes = encodeField(text, field.kind, field.byteSize);
  if (!bytes) return;
  const cycle = useDebugStore.getState().snapshot.cycle;
  if (
    dispatchPopoutRpc({
      op: 'editWatchField',
      id,
      offset: field.offset,
      address: field.address,
      text,
      cycle,
    })
  )
    return;
  const client = telemetryBus.probexClient,
    epoch = telemetryBus.controlEpoch;
  const chip = useSessionStore.getState().selectedChipId;
  const valid = () => {
    const { snapshot, status, selectedFrame } = useDebugStore.getState();
    const watch = snapshot.watchVariables.find((w) => w.id === id);
    return (
      !!client &&
      client === telemetryBus.probexClient &&
      client.isConnected() &&
      !client.getSession()?.streaming &&
      status === 'halted' &&
      !selectedFrame &&
      !useFirmwareStore.getState().offlineCrashDump &&
      !useSessionStore.getState().isFlashing &&
      chip === useSessionStore.getState().selectedChipId &&
      !telemetryBus.executingStep &&
      !telemetryBus.controlPending &&
      epoch === telemetryBus.controlEpoch &&
      !!watch?.children?.includes(field) &&
      watch.address + field.offset === field.address
    );
  };
  if (valid() && ramRange(chip, field.address, bytes.length))
    void writeBytes(field.address, bytes, valid);
}

export function editWatchValue(id: string, val: number): void {
  const { snapshot } = useDebugStore.getState();
  const target = snapshot.watchVariables.find((w) => w.id === id);
  if (
    !target ||
    !ramRange(useSessionStore.getState().selectedChipId, target.address, widthOf(target.type))
  )
    return;
  if (dispatchPopoutRpc({ op: 'editWatchValue', id, value: val, cycle: snapshot.cycle })) return;
  const epoch = telemetryBus.controlEpoch;
  const valid = () => {
    const state = useDebugStore.getState();
    return (
      state.status === 'halted' &&
      !state.selectedFrame &&
      state.snapshot.watchVariables.includes(target) &&
      epoch === telemetryBus.controlEpoch &&
      !telemetryBus.controlPending &&
      !telemetryBus.executingStep &&
      !useSessionStore.getState().isFlashing &&
      !telemetryBus.probexClient?.getSession()?.streaming
    );
  };
  if (valid()) void writeBytes(target.address, encodeWatchValueBytes(target.type, val), valid);
}

export function removeWatch(id: string): void {
  if (dispatchPopoutRpc({ op: 'removeWatch', id })) return;
  useDebugStore.getState().setSnapshot(telemetryBus.snapshotCache.removeWatchVariable(id));
  checkWatchRate();
}

export function editLocalVariable(
  lv: LiveLocalVariable, text: string,
  reject: (message: string) => void = useUiStore.getState().setErrorBanner
): void {
  const bytes = localBytes(lv, text);
  const unavailable = '无法确认局部变量的位置或可写状态';
  if (!bytes) return reject(unavailable);
  const { snapshot, hardwareCallStack } = useDebugStore.getState();
  if (
    dispatchPopoutRpc({
      op: 'editLocalVariable',
      name: lv.name,
      locationLabel: lv.locationLabel,
      address: lv.address,
      text,
      cycle: snapshot.cycle,
    })
  )
    return;
  const frame = hardwareCallStack?.[0];
  const epoch = telemetryBus.controlEpoch;
  const valid = () => {
    const state = useDebugStore.getState();
    return (
      state.status === 'halted' &&
      !state.selectedFrame &&
      state.hardwareCallStack?.[0] === frame &&
      state.snapshot.cycle === snapshot.cycle &&
      !telemetryBus.executingStep &&
      !telemetryBus.controlPending &&
      epoch === telemetryBus.controlEpoch &&
      !useSessionStore.getState().isFlashing &&
      !useFirmwareStore.getState().offlineCrashDump
    );
  };
  if (!valid()) return reject('调试状态已改变，请重新编辑');
  if (lv.address !== undefined) {
    if (!ramRange(useSessionStore.getState().selectedChipId, lv.address, bytes.length))
      return reject(unavailable);
    void writeBytes(lv.address, bytes, valid, reject);
  } else {
    const label = lv.locationLabel.trim();
    const name = /\((x[0-9]+)\)$/.exec(label)?.[1] ?? label;
    if (![1, 2, 4].includes(bytes.length) ||
        !snapshot.registers.some(r => (r.name === name || r.alias === name) && !r.readOnly))
      return reject(unavailable);
    const view = new DataView(bytes.buffer);
    const signed = lv.watchType === 'i32';
    const value =
      bytes.length === 1 && signed
        ? view.getInt8(0)
        : bytes.length === 2 && signed
          ? view.getInt16(0, true)
          : view.getUint32(0, true);
    void writeRegister(name, value >>> 0, valid, reject);
  }
}

export function clearSamples(): void {
  if (dispatchPopoutRpc({ op: 'clearSamples' })) return;
  telemetryBus.resetScope(undefined, true);
  useDebugStore.getState().setSamples([]);
}
