// SPDX-License-Identifier: BSD-3-Clause
import { selectCore, togglePeriodicStream } from './probeSessionController';
import { exportScopeRecording, selectScopePeriod, setChannelDisplay } from './scopeSampling';
import { openSignalDockPanel, openWatchWaveform } from './watchWaveform';
import { dispatchPopoutRpc, type PopoutRpcCommand } from '../services/windowSync';
import { rttPollPeriods } from '../engine/rttPoll';
import { useDebugStore, useFirmwareStore, useSessionStore, useUiStore } from '../stores';
import { telemetryBus } from '../services/telemetryBus';
import {
  addWatchpoint,
  addWatchSymbol,
  changeWatchType,
  clearFault,
  clearSamples,
  editPeripheralRegister,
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
export function executePopoutRpcCommand(cmd: PopoutRpcCommand): void {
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
    case 'writeRegister':
      void writeRegister(cmd.name, cmd.value);
      break;
    case 'writeBytes':
      void writeBytes(cmd.addr, new Uint8Array(cmd.bytes));
      break;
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
    case 'removeWatch':
      return removeWatch(cmd.id);
    case 'changeWatchType':
      return changeWatchType(cmd.id, cmd.type, cmd.layout);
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
