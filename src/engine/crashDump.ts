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

export function parseCrashDumpJson(text: string): DecodedCrashDump {
  const parsed = JSON.parse(text) as Partial<CrashDumpBundle>;
  if (parsed.format !== 'probex-crash-dump' || parsed.version !== 1) {
    throw new Error('无效的 .probex-dump 离线故障快照文件格式。');
  }
  if (!Array.isArray(parsed.registers) || !parsed.fault || !parsed.rtos) {
    throw new Error('快照文件缺少核心寄存器或故障上下文数据。');
  }
  const bundle = parsed as CrashDumpBundle;
  const memoryRegions: MemoryRegionSlice[] = (bundle.memorySlices ?? []).map((s) => ({
    name: s.name,
    baseAddr: s.baseAddr >>> 0,
    writable: false,
    data: base64ToBytes(s.dataBase64 || ''),
  }));
  return { bundle, memoryRegions };
}
