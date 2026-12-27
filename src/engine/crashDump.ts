// SPDX-License-Identifier: BSD-3-Clause
/**
 * ProbeX Offline Crash Snapshot (`.probex-dump`) Serializer & Loader
 *
 * Packages complete post-mortem debug state — CPU registers, unwound call stack,
 * Fault diagnostic report, RTOS snapshot, Watch variables, RAM/Memory slices, and RTT logs —
 * into a self-contained portable file for offline root-cause replay without hardware attached.
 */

import {
  CrashDumpBundle,
  CpuArchitecture,
  FaultDiagnosticReport,
  MemoryRegionSlice,
  RegisterInfo,
  RtosSnapshot,
  RttLogEntry,
  StackFrame,
  WatchVariable,
} from '../types/debugger';

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.byteLength; i += chunk) {
    const sub = bytes.subarray(i, Math.min(bytes.byteLength, i + chunk));
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i) & 0xff;
  }
  return out;
}

export function buildCrashDumpBundle(params: {
  elfFileName: string;
  architecture: CpuArchitecture;
  chipId?: string;
  pc: number;
  cycle: number;
  registers: RegisterInfo[];
  stackFrames: StackFrame[];
  fault: FaultDiagnosticReport;
  rtos: RtosSnapshot;
  watchVariables: WatchVariable[];
  memoryRegions: MemoryRegionSlice[];
  rttLogs: RttLogEntry[];
  notes?: string;
}): CrashDumpBundle {
  return {
    format: 'probex-crash-dump',
    version: 1,
    capturedAt: new Date().toISOString(),
    elfFileName: params.elfFileName,
    architecture: params.architecture,
    chipId: params.chipId,
    pc: params.pc >>> 0,
    cycle: params.cycle,
    registers: params.registers,
    stackFrames: params.stackFrames,
    fault: params.fault,
    rtos: params.rtos,
    watchVariables: params.watchVariables,
    memorySlices: params.memoryRegions.map((m) => ({
      name: m.name,
      baseAddr: m.baseAddr >>> 0,
      writable: m.writable,
      // Cap each exported slice at 64 KB to keep dump portable
      dataBase64: bytesToBase64(m.data.subarray(0, Math.min(65536, m.data.byteLength))),
    })),
    rttTail: params.rttLogs.slice(-120),
    notes: params.notes,
  };
}

export function downloadCrashDump(bundle: CrashDumpBundle): void {
  const json = JSON.stringify(bundle, null, 2);
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const baseName = bundle.elfFileName.replace(/\.elf$/i, '');
  const a = document.createElement('a');
  a.href = url;
  a.download = `${baseName}_${stamp}.probex-dump`;
  a.click();
  URL.revokeObjectURL(url);
}

export interface DecodedCrashDump {
  bundle: CrashDumpBundle;
  memoryRegions: MemoryRegionSlice[];
}

function requireField(ok: unknown, field: string): asserts ok {
  if (!ok) throw Error(`Invalid .probex-dump field: ${field}`);
}

const address = (value: number) => Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff;
const text = (value: unknown) => typeof value === 'string';
const rows = <T>(items: T[], valid: (item: T) => boolean) =>
  Array.isArray(items) && items.every(item => item && typeof item === 'object' && valid(item));
const frames = (items: StackFrame[]) => rows(items, f =>
  text(f.functionName) && address(f.address) && address(f.sp) && Number.isInteger(f.level) &&
  (!f.inlineCalls || rows(f.inlineCalls, c => text(c.name))) && (!f.locals || rows(f.locals, l => text(l.name))));

export function parseCrashDumpJson(source: string): DecodedCrashDump {
  // Check all the collections consumed by the workbench before publishing a dump.
  const b: CrashDumpBundle = JSON.parse(source);
  requireField(b?.format === 'probex-crash-dump' && b.version === 1, 'format/version');
  requireField(text(b.capturedAt) && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(b.capturedAt) &&
    Number.isFinite(Date.parse(b.capturedAt)) &&
    new Date(b.capturedAt.slice(0, 10)).toISOString().slice(0, 10) === b.capturedAt.slice(0, 10), 'capturedAt');
  requireField(text(b.elfFileName) && b.elfFileName.trim() && (b.chipId === undefined || (text(b.chipId) && b.chipId.trim())), 'elfFileName/chipId');
  requireField(['ARM_CORTEX_M', 'RISCV_RV32'].includes(b.architecture), 'architecture');
  requireField(b.notes === undefined || text(b.notes), 'notes');
  requireField(address(b.pc) && Number.isSafeInteger(b.cycle) && b.cycle >= 0, 'pc/cycle');
  requireField(rows(b.registers, r => text(r.name) && Number.isFinite(r.value) &&
    (!r.bitFields || Array.isArray(r.bitFields))), 'registers');
  requireField(frames(b.stackFrames), 'stackFrames');
  const f = b.fault;
  requireField(f && typeof f.hasFault === 'boolean' && text(f.exceptionName) && text(f.exceptionCode) &&
    rows(f.flags, flag => text(flag.name) && text(flag.summary)) &&
    rows(f.rootCauses, c => text(c.title) && Array.isArray(c.remediation) && c.remediation.every(text)), 'fault');
  const r = b.rtos;
  requireField(r && text(r.kernel) && text(r.kernelVersion) && r.cpuLoad &&
    [r.tickCount, r.tickRateHz, r.cpuLoad.isrPercent, r.cpuLoad.taskPercent, r.cpuLoad.idlePercent].every(Number.isFinite) &&
    rows(r.tasks, t => text(t.name) && text(t.id) && address(t.pc) && address(t.sp) &&
      Number.isFinite(t.cpuPercent) && frames(t.stackFrames)) &&
    rows(r.syncObjects, o => text(o.name) && Array.isArray(o.waitingTasks)) &&
    rows(r.timers, t => text(t.name)) && rows(r.lanes, l => text(l.name)), 'rtos');
  requireField(rows(b.watchVariables, w => text(w.name) && text(w.id) && text(w.type) && address(w.address) &&
    (!w.children || rows(w.children, c => text(c.name)))), 'watchVariables');
  requireField(rows(b.rttTail, log => text(log.message) && Number.isFinite(log.timestampMs)), 'rttTail');
  requireField(rows(b.memorySlices, m => text(m.name) && address(m.baseAddr) && text(m.dataBase64) &&
    m.dataBase64.length <= 87384), 'memorySlices');
  const memoryRegions = b.memorySlices.map((m, i) => {
    const field = `memorySlices[${i}].dataBase64`;
    let data: Uint8Array;
    try { data = base64ToBytes(m.dataBase64); } catch { throw Error(`Invalid .probex-dump field: ${field}`); }
    requireField(data.length <= 65536 && m.baseAddr + data.length <= 0x1_0000_0000, field);
    return { name: m.name, baseAddr: m.baseAddr, writable: false, data };
  });
  return { bundle: b, memoryRegions };
}
