// SPDX-License-Identifier: BSD-3-Clause
import { create } from 'zustand';
import {
  Breakpoint,
  ExecutionStatus,
  FaultDiagnosticReport,
  InstructionTraceEntry,
  MemoryRegionSlice,
  RtosSnapshot,
  RttLogEntry,
  StackFrame,
  SwoItmPacket,
  Watchpoint,
  WaveformSample,
} from '../types/debugger';
import { blankSnapshot } from '../engine/workbenchSnapshot';
import { telemetryBus } from '../services/telemetryBus';

export type DebugSnapshot = ReturnType<typeof blankSnapshot>;

interface DebugState {
  // Set only on snapshots received from the main window.
  popoutEditVersion?: number;
  followPc: boolean;
  disconnectedSnapshot: DebugSnapshot | null;
  selectedFrame: StackFrame | null;
  stopLabel: string | null;
  waitingForStep: boolean;
  status: ExecutionStatus;
  snapshot: DebugSnapshot;
  gdbPoints: [number, number, number][];
  breakpointPolicy: Breakpoint['type'];
  breakpoints: Breakpoint[];
  watchpoints: Watchpoint[];
  samples: WaveformSample[];
  rttLogs: RttLogEntry[];
  swoPackets: SwoItmPacket[];
  traceHistory: InstructionTraceEntry[];
  inspectedTaskId: string | null;
  focusAddress: number | null;
  memoryFocusAddr: number | null;
  memoryRevision: number;
  memoryRequest: { address: number; error?: string } | null;
  liveRunningWatch: boolean;
  hardwareFaultReport: FaultDiagnosticReport | null;
  hardwareCallStack: StackFrame[] | null;
  rtosIssue: import('../engine/hardwareRtosParser').RtosWalkEvidence | null;
  hardwareRtosSnapshot: RtosSnapshot | null;
  hardwareMemorySlice: MemoryRegionSlice | null;
  traceVersion: number;
  profilingVersion: number;
  coverageVersion: number;

  setStatus: (status: ExecutionStatus) => void;
  setSnapshot: (snapshot: DebugSnapshot) => void;
  setBreakpoints: (bps: Breakpoint[] | ((prev: Breakpoint[]) => Breakpoint[])) => void;
  setWatchpoints: (wps: Watchpoint[] | ((prev: Watchpoint[]) => Watchpoint[])) => void;
  setSamples: (samples: WaveformSample[]) => void;
  setRttLogs: (logs: RttLogEntry[] | ((prev: RttLogEntry[]) => RttLogEntry[])) => void;
  setSwoPackets: (pkts: SwoItmPacket[] | ((prev: SwoItmPacket[]) => SwoItmPacket[])) => void;
  setTraceHistory: (
    hist: InstructionTraceEntry[] | ((prev: InstructionTraceEntry[]) => InstructionTraceEntry[])
  ) => void;
  setInspectedTaskId: (id: string | null) => void;
  setFocusAddress: (addr: number | null) => void;
  setMemoryFocusAddr: (addr: number | null) => void;
  toggleLiveRunningWatch: () => void;
  setHardwareFaultReport: (report: FaultDiagnosticReport | null) => void;
  setHardwareCallStack: (frames: StackFrame[] | null) => void;
  setHardwareRtosSnapshot: (rtos: RtosSnapshot | null) => void;
  setHardwareMemorySlice: (slice: MemoryRegionSlice | null) => void;
  bumpTraceVersion: () => void;
  bumpProfilingVersion: () => void;
  bumpCoverageVersion: () => void;
}

export const useDebugStore = create<DebugState>((set) => ({
  disconnectedSnapshot: null, followPc: true, selectedFrame: null, stopLabel: null,
  waitingForStep: false,
  status: 'halted',
  snapshot: telemetryBus.snapshotCache.getSnapshot(),
  gdbPoints: [],
  breakpointPolicy: 'HW',
  breakpoints: [],
  watchpoints: [],
  samples: [],
  rttLogs: [],
  swoPackets: [],
  traceHistory: [],
  inspectedTaskId: null,
  focusAddress: null,
  memoryFocusAddr: null, memoryRevision: 0, memoryRequest: null,
  liveRunningWatch: true,
  hardwareFaultReport: null,
  hardwareCallStack: null,
  hardwareRtosSnapshot: null, rtosIssue: null,
  hardwareMemorySlice: null,
  traceVersion: 0,
  profilingVersion: 0,
  coverageVersion: 0,

  setStatus: (status) => set(status === 'halted' ? { status } : { status, selectedFrame: null, stopLabel: null }),
  setSnapshot: (snapshot) => set({ snapshot }),
  setBreakpoints: (bps) =>
    set((s) => ({ breakpoints: typeof bps === 'function' ? bps(s.breakpoints) : bps })),
  setWatchpoints: (wps) =>
    set((s) => ({ watchpoints: typeof wps === 'function' ? wps(s.watchpoints) : wps })),
  setSamples: (samples) => set({ samples }),
  setRttLogs: (logs) =>
    set((s) => ({ rttLogs: typeof logs === 'function' ? logs(s.rttLogs) : logs })),
  setSwoPackets: (pkts) =>
    set((s) => ({ swoPackets: typeof pkts === 'function' ? pkts(s.swoPackets) : pkts })),
  setTraceHistory: (hist) =>
    set((s) => ({ traceHistory: typeof hist === 'function' ? hist(s.traceHistory) : hist })),
  setInspectedTaskId: (inspectedTaskId) => set({ inspectedTaskId }),
  setFocusAddress: (focusAddress) => set({ focusAddress, selectedFrame: null }),
  setMemoryFocusAddr: (memoryFocusAddr) => set(s => ({ memoryFocusAddr, memoryRevision: s.memoryRevision + 1, memoryRequest: null })),
  toggleLiveRunningWatch: () => set((s) => ({ liveRunningWatch: !s.liveRunningWatch })),
  setHardwareFaultReport: (hardwareFaultReport) => set({ hardwareFaultReport }),
  setHardwareCallStack: (hardwareCallStack) => set({ hardwareCallStack, disconnectedSnapshot: null, selectedFrame: null, stopLabel: null, followPc: true }),
  setHardwareRtosSnapshot: (hardwareRtosSnapshot) => set({ hardwareRtosSnapshot, rtosIssue: null }),
  setHardwareMemorySlice: (hardwareMemorySlice) => set({ hardwareMemorySlice, memoryRequest: null }),
  bumpTraceVersion: () => set((s) => ({ traceVersion: s.traceVersion + 1 })),
  bumpProfilingVersion: () => set((s) => ({ profilingVersion: s.profilingVersion + 1 })),
  bumpCoverageVersion: () => set((s) => ({ coverageVersion: s.coverageVersion + 1 })),
}));
