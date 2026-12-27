// SPDX-License-Identifier: BSD-3-Clause
import { selectCore, togglePeriodicStream } from './probeSessionController';
import { exportScopeRecording, selectScopePeriod, setChannelDisplay } from './scopeSampling';
import { openSignalDockPanel, openWatchWaveform } from './watchWaveform';
import { dispatchPopoutRpc, type PopoutRpcCommand } from '../services/windowSync';
import { evaluateCurrentFrameLocals, formatTypedScalar } from '../engine/dwarfInfoParser';
import { rttPollPeriods } from '../engine/rttPoll';
import { useDebugStore, useFirmwareStore, useSessionStore, useUiStore } from '../stores';
import { telemetryBus } from '../services/telemetryBus';
import { beginLiveWatchEdit } from './liveWatchEdit';
import {
  addEvaluatedWatch,
  addWatchpoint,
  addWatchSymbol,
  changeWatchType,
  clearFault,
  clearSamples,
  editLocalVariable,
  editPeripheralRegister,
  editWatchField,
  editWatchValue,
  jumpToAddress,
  refreshPeripheralFromHardware,
  resetProfiling,
  removeWatch,
  requestHardwareMemoryPage,
  runProbeQuickAction,
  selectStackFrame,
  sendTerminal,
  toggleHaltOnly,
  toggleLiveRunningWatch,
  toggleWatchPlot,
  writeBytes,
  writeRegister,
} from './debugExecutionController';

export function clearTerminalLogs(source: 'RTT' | 'SWO'): void {
  if (dispatchPopoutRpc({ op: 'clearTerminalLogs', source })) return;
  const debug = useDebugStore.getState();
  if (source === 'RTT') debug.setRttLogs([]);
  if (source === 'SWO') debug.setSwoPackets([]);
}

export function setRttPolling(settings: Omit<Extract<PopoutRpcCommand, { op: 'setRttPolling' }>, 'op'>): void {
  if (dispatchPopoutRpc({ op: 'setRttPolling', ...settings })) return;
  const { enabled, channel, period } = settings;
  if (typeof enabled === 'boolean') useSessionStore.getState().setRttAutoPoll(enabled);
  if (channel === 0 || channel === 1) useUiStore.getState().setTerminalChannel(channel);
  if (rttPollPeriods.some(candidate => candidate === period))
    useUiStore.getState().setTerminalPeriod(period!);
}

/**
 * Executes an incoming bidirectional RPC command from a detached multi-monitor pop-out window.
 */
export function executePopoutRpcCommand(
  cmd: PopoutRpcCommand,
  reject: (message: string) => void = useUiStore.getState().setErrorBanner
): void {
  switch (cmd.op) {
    case 'followPc': {
      const { snapshot, focusAddress } = useDebugStore.getState();
      useDebugStore.setState(
        cmd.follow
          ? { followPc: true, selectedFrame: null, focusAddress: snapshot.pc }
          : { followPc: false, focusAddress: focusAddress ?? snapshot.pc }
      );
      break;
    }
    case 'resetProfiling':
      return resetProfiling();
    case 'selectCore': {
      const s = useSessionStore.getState();
      if (
        s.probexSession?.activeTransport &&
        !s.isFlashing &&
        !s.probexSession.streaming &&
        Number.isSafeInteger(cmd.hart) &&
        cmd.hart >= 0
      )
        void selectCore(cmd.hart);
      break;
    }
    case 'writeRegister': {
      if (
        typeof cmd.name !== 'string' ||
        !Number.isInteger(cmd.value) ||
        (cmd.cycle !== undefined && useDebugStore.getState().snapshot.cycle !== cmd.cycle)
      )
        return;
      void writeRegister(cmd.name, cmd.value);
      break;
    }
    case 'writeBytes': {
      if (
        !Number.isInteger(cmd.addr) ||
        cmd.addr < 0 ||
        !Array.isArray(cmd.bytes) ||
        cmd.bytes.length < 1 ||
        cmd.bytes.length > 8 ||
        !cmd.bytes.every((b) => Number.isInteger(b) && b >= 0 && b <= 255) ||
        (cmd.cycle !== undefined && useDebugStore.getState().snapshot.cycle !== cmd.cycle)
      )
        return;
      void writeBytes(cmd.addr, new Uint8Array(cmd.bytes));
      break;
    }
    case 'requestHardwareMemoryPage':
      requestHardwareMemoryPage(cmd.baseAddr);
      break;
    case 'sendTerminal':
      sendTerminal(cmd.cmd, cmd.channel, cmd.raw === true);
      break;
    case 'clearTerminalLogs':
      return clearTerminalLogs(cmd.source);
    case 'setRttPolling':
      return setRttPolling(cmd);
    case 'jumpToAddress':
      jumpToAddress(cmd.addr, cmd.isData);
      break;
    case 'runProbeQuickAction':
      runProbeQuickAction(cmd.action);
      break;
    case 'selectFrame': {
      const state = useDebugStore.getState();
      const frame = state.hardwareCallStack?.find(
        (f) => f.level === cmd.frame.level && f.sp === cmd.frame.sp && f.address === cmd.frame.address
      );
      if (state.snapshot.cycle === cmd.cycle && frame) selectStackFrame(frame);
      break;
    }
    case 'addWatchSymbol': {
      const symbol = useFirmwareStore
        .getState()
        .elf.symbols.find(
          (s) =>
            s.index === cmd.index && s.name === cmd.name && s.value === cmd.address && s.type === 'OBJECT'
        );
      if (symbol) addWatchSymbol(symbol);
      break;
    }
    case 'addEvaluatedWatch':
      if (typeof cmd.name === 'string' && Number.isInteger(cmd.addr) && cmd.addr >= 0) {
        addEvaluatedWatch(cmd.name, cmd.addr, cmd.type, cmd.initial);
      }
      break;
    case 'removeWatch':
      return removeWatch(cmd.id);
    case 'changeWatchType':
      return changeWatchType(cmd.id, cmd.type, cmd.layout);
    case 'editWatchValue': {
      const { snapshot } = useDebugStore.getState();
      if (
        typeof cmd.id !== 'string' ||
        typeof cmd.value !== 'number' ||
        !Number.isFinite(cmd.value) ||
        (cmd.cycle !== undefined && snapshot.cycle !== cmd.cycle)
      )
        return;
      editWatchValue(cmd.id, cmd.value);
      break;
    }
    case 'editWatchField': {
      const { snapshot } = useDebugStore.getState();
      if (
        typeof cmd.id !== 'string' ||
        typeof cmd.text !== 'string' ||
        (cmd.cycle !== undefined && snapshot.cycle !== cmd.cycle)
      )
        return;
      const watch = snapshot.watchVariables.find((w) => w.id === cmd.id);
      const field = watch?.children?.find(
        (f) => f.offset === cmd.offset && f.address === cmd.address
      );
      if (field) editWatchField(cmd.id, field, cmd.text);
      break;
    }
    case 'editLocalVariable': {
      const state = useDebugStore.getState();
      const { elf, offlineCrashDump } = useFirmwareStore.getState();
      const { snapshot, hardwareCallStack } = state;
      const frame = hardwareCallStack?.[0];
      if (typeof cmd.name !== 'string' || typeof cmd.text !== 'string' || offlineCrashDump ||
          state.status !== 'halted' || state.selectedFrame || snapshot.cycle !== cmd.cycle ||
          (elf.nativeImageId ? frame?.address !== snapshot.pc : !elf.fileSize))
        return reject('调试状态已改变，请重新编辑');

      // Resolve from the owner's stop, using the same source as WatchLocalsPanel.
      // Never take a writable address or register directly from the child.
      const locals = elf.nativeImageId
        ? (frame?.locals ?? []).map(({ raw, byteSize, scalarKind, bitsHigh, ...local }) => ({
            ...local, byteSize, ...formatTypedScalar(raw, local.typeName, byteSize, scalarKind, bitsHigh),
          }))
        : evaluateCurrentFrameLocals(elf, snapshot.pc, snapshot.registers,
            address => telemetryBus.snapshotCache.readByte(address)).locals;
      const matches = locals.filter(local => local.name === cmd.name &&
        local.locationLabel === cmd.locationLabel && local.address === cmd.address);
      if (matches.length !== 1) return reject('无法确认局部变量的位置或可写状态');
      editLocalVariable(matches[0]!, cmd.text, reject);
      break;
    }
    case 'liveWatchWrite': {
      if (typeof cmd.value !== 'number' || !Number.isFinite(cmd.value)) return;
      const target = useDebugStore
        .getState()
        .snapshot.watchVariables.find(
          (w) => w.id === cmd.id && w.address === cmd.address && w.type === cmd.type
        );
      if (target) {
        const commit = beginLiveWatchEdit(target);
        if (commit) void commit(cmd.value);
      }
      break;
    }
    case 'toggleLiveRunningWatch':
      return toggleLiveRunningWatch();
    case 'toggleHaltOnly':
      return toggleHaltOnly(cmd.id);
    case 'openWatchWaveform':
      return openWatchWaveform(cmd.id);
    case 'openSignalDockPanel':
      return openSignalDockPanel(cmd.id);
    case 'togglePeriodicStream':
      return togglePeriodicStream(cmd.enable, cmd.periodUs, cmd.trace);
    case 'selectScopePeriod':
      return selectScopePeriod(cmd.periodUs);
    case 'clearTrace':
      if (telemetryBus.traceCapture) {
        useUiStore.getState().setErrorBanner('请先停止采集再清空时间轴');
        return;
      }
      telemetryBus.traceArchive = null;
      useDebugStore.getState().bumpTraceVersion();
      break;
    case 'setChannelDisplay':
      setChannelDisplay(cmd.id, cmd.display);
      break;
    case 'toggleWatchPlot':
      toggleWatchPlot(cmd.id);
      break;
    case 'exportScopeRecording':
      return void exportScopeRecording();
    case 'clearSamples':
      clearSamples();
      break;
    case 'clearFault':
      clearFault();
      break;
    case 'editPeripheralRegister':
      if (
        typeof cmd.periphName !== 'string' ||
        typeof cmd.regName !== 'string' ||
        !Number.isInteger(cmd.newVal) ||
        (cmd.cycle !== undefined && useDebugStore.getState().snapshot.cycle !== cmd.cycle)
      )
        return;
      editPeripheralRegister(cmd.periphName, cmd.regName, cmd.newVal);
      break;
    case 'refreshPeripheralFromHardware':
      refreshPeripheralFromHardware(cmd.periphName, cmd.regName);
      break;
    case 'addWatchpoint':
      addWatchpoint(cmd.addr, cmd.size, cmd.access);
      break;
  }
}
