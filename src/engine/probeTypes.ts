// SPDX-License-Identifier: BSD-3-Clause
import type { StepWire } from './stepSnapshot';
import { type StepReply } from './stepDelivery';
import { type StepTiming } from './stepTiming';
import { type NativeStop } from './nativeDebug';
import type { StepChain } from './stepQueue';
import type { NativeRule } from './nativeBreakpoint';
import { rvCapabilities } from './rvCapabilities';
import {
  ProbeXDebugTransportKind,
  ProbeXDebugTransportRecord,
  ProbeXElectricalCaps,
  ProbeXElectricalStatus,
  ProbeXFirmwareInfo,
  ProbeXHelloInfo,
  ProbeXLimits,
  ProbeXNativeDebugCaps,
  ProbeXTunnelVersion,
} from './probexProtocol';
import { type Breakpoint, type Watchpoint, type WatchVariable } from '../types/debugger';

export type ProbeXConnectionLink = 'virtual-v2' | 'webusb' | 'ws-usb-daemon' | 'tauri-usb';

export interface ProbeXDiscoveredSession {
  reconnectRequired?: boolean;
  reconnectReason?: string;
  link: ProbeXConnectionLink;
  deviceLabel: string;
  hello: ProbeXHelloInfo;
  firmware: ProbeXFirmwareInfo;
  tunnels: ProbeXTunnelVersion[];
  limits: ProbeXLimits;
  transports: ProbeXDebugTransportRecord[];
  electricalCaps: ProbeXElectricalCaps | null;
  electricalStatus: ProbeXElectricalStatus | null;
  nativeCaps: ProbeXNativeDebugCaps | null;
  targetLost?: boolean;
  activeTransport: {
    kind: ProbeXDebugTransportKind;
    name: string;
    arch: 'ARM_CORTEX_M' | 'RISCV_RV32';
    clockHz: number;
    generation: number;
    idcodeOrDpidr: number;
    jtagFlags?: number;
    swdFlags?: number;
    swdDfpCaps?: number[];
    wchTargetId?: string;
    rv?: ReturnType<typeof rvCapabilities>;
  } | null;
  streaming: boolean;
  sampleSource?: 'probe' | 'burst' | 'host';
  streamSamplesRx: number;
}

export interface ProbeXWireLogEvent {
  direction: 'TX' | 'RX' | 'SYS';
  raw: string;
  summary: string;
}

export interface ProbeXPeriodicSampleBatch {
  seq?: number;
  late?: boolean;
  arch: 'ARM_CORTEX_M' | 'RISCV_RV32';
  timerHz: number;
  sampleBytes: number;
  first?: number;
  burst?: number;
  gap?: boolean;
  records: Array<{ timestampMs: number; ticks?: number | bigint; data: Uint8Array }>;
}

export interface IProbeXFrameTransport {
  readonly linkKind: ProbeXConnectionLink;
  readonly label: string;
  open(
    onRxFrame: (bytes: Uint8Array) => void,
    onClosed: (reason?: string) => void
  ): Promise<void>;
  sendFrame(bytes: Uint8Array, prepareSecondary?: boolean): Promise<void>;
  setStreaming?(streaming: boolean): void;
  close(): Promise<void>;
  isOpen(): boolean;
}

export interface TauriInternalsLike {
  probeTransfer?: <T>(cmd: 'cortex_debug_arm' | 'probex_v2_send', payload: Record<string, unknown>, signal: AbortSignal) => Promise<T>;
  captureStop?: (payload: Record<string, unknown>, signal: AbortSignal) => Promise<StepReply>;
  invoke: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
  transformCallback?: (cb: (payload: unknown) => void, once?: boolean) => number;
  unregisterCallback?: (id: number) => void;
}

export type CaptureAction = 'resume' | 'reset' | 'step' | 'halt' | 'runTo' | 'monitor';
export type StepResult = { pc?: number; capture?: ObStepCapture };

export type EventPlan = {
  extra?: [number,number|null][];
  task?: number;
  sp_below?: number;
  value?: number;
  mask?: number;
  limit:number; condition:string; current_tcb?:number };
export interface StepPlan {
  monitor?: EventPlan;
  goal_revision?: number;
  goal_timeout_ms?: number;
  write_size?: number;
  run_hart?: number;
  memory?: string;
  instruction?: { hart: number; memory?: string; stack: boolean };
  input?: number;
  source?: [number, boolean, number];
  step_out?: number;
  chain?: StepChain;
  onRunning?: () => void;
  cursor?: boolean;
  past?: { id: number; points: [number, number, number[]][] };
  watches?: [number, number][];
  repeat?: number;
  rules?: (NativeRule & { slot: number; fingerprint: number[] })[];
  first_id?: number;
}
export interface TemporaryPoint { address: number; id: number }
export interface SessionView {
  generation: number;
  points: (Breakpoint | Watchpoint)[];
  armed: string[];
}
export type WatchSample = Pick<WatchVariable, 'address' | 'type' | 'children' | 'bits' | 'bitsHigh'> & { id?: string; value: number | null };
export interface ObStepCapture {
  wire?: StepWire;
  timing?: StepTiming;
  queue_us?: number;
  acquire_us?: number;
  work_us?: number;
  session?: { generation: number; hits: [string, number][] };
  values?: WatchSample[];
  messages?: string[];
  debug?: NativeStop | null;
  source_completed?: boolean;
  stop_notice?: string;
  write_completed?: boolean;
  running_us?: number;
  events?: {address:number;at_us:number;ra:number;frames:{function:string;pc:number;file?:string;line?:number}[];pc:number;sp:number;tcb?:number;before:number;after:number;matched:boolean;writer?:[number,number,number]}[];
  writer?: [number, number, number] | null;
  timed_out?: boolean;
  serial: number;
  session_id: number;
  continuable: boolean;
  revision: number;
  intermediate: number[];
  skipped: number[];
  accepted: boolean;
  watch_data: number[];
  watches?: [number, number][];
  polls: number;
  stop_wait?: {
    rounds: number;
    firmware_reads: number;
    max_limit: number;
    host_gap_us: number;
    running_lower_us: number;
    halted_upper_us: number | null;
  };
  entered_ms: number;
  completed_ms: number;
  registers: number[];
  stack: number[] | null;
  timings: [number, number][];
}

export interface EngineState {
  sessionId: number;
  hart: number;
  temporary?: boolean;
  gdbPoints: [number, number, number][];
  gdbRecovery?: string | null;
  target: 'uncertain' | 'running' | 'halted';
  revision: number;
  gdb: boolean;
  programming: boolean;
}

export interface ProbeXClientCallbacks {
  onCortexQuery?: (query: import('./cortexEngine').CortexPendingQuery) => Promise<number | null>;
  onCortexQueryEnd?: () => void;
  targetChipId?: () => string;
  onWireLog: (ev: ProbeXWireLogEvent) => void;
  onSessionUpdate: (session: ProbeXDiscoveredSession | null) => void;
  onSamplingError?: (message: string) => void;
  onPeriodicBatch: (batch: ProbeXPeriodicSampleBatch) => void;
  onDisconnected: (reason?: string) => void;
  onMetricsDelta: (delta: { framesRx?: number; bytesRx?: number; rpcTx?: number; rpcRx?: number; latencyMs?: number }) => void;
}
