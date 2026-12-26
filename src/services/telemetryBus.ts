// SPDX-License-Identifier: BSD-3-Clause
import type { ScopeRecording } from '../engine/scopeRecording';
import { createStore } from 'zustand/vanilla';
import { scopeLayout } from '../engine/watchTypes';
import { instructionAt } from '../engine/instructionIndex';
import { TraceArchive } from '../engine/traceArchive';
import { WaveformRingBuffer } from '../engine/waveformRingBuffer';
import { WorkbenchSnapshot, emptyElf, blankSnapshot } from '../engine/workbenchSnapshot';
import { demangleCppSymbol } from '../engine/demangler';
import { ProbeXSessionClient } from '../engine/probexClient';
import { ElfSymbol, InstructionTraceEntry, ParsedElfImage, ProfilingHotspot } from '../types/debugger';

/**
 * Non-React high-frequency telemetry buffers and mutable native session handles.
 * Kept outside Zustand/React state so 1kHz-50kHz streams never trigger full-tree reconciliation.
 */
export interface PcSampleBucket {
  functionName: string;
  demangledName: string;
  address: number;
  samples: number;
}

class TelemetryBus {
  waveformRing: WaveformRingBuffer = new WaveformRingBuffer(65536);
  snapshotCache: WorkbenchSnapshot = new WorkbenchSnapshot(emptyElf);
  probexClient: ProbeXSessionClient | null = null;

  traceCapture: TraceArchive | null = null;
  traceArchive: TraceArchive | null = null;

  coverageMap: Map<number, number> = new Map();
  pcSampleCounts: Map<string, PcSampleBucket> = new Map();

  bpHwSlotMap: Map<string, number> = new Map();
  bpExtraSlots: Map<string, number[]> = new Map();
  bpHwSlotCounter = 1;

  packetIdSeq = 1;
  rttSeq = 10000;
  traceSeq = 1;
  importSeq = 0;

  lastSessionSyncMs = 0;
  lastStreamStatsSyncMs = 0;

  manualDisconnect = false;
  reconnectTimer: number | null = null;

  executingStep = false;
  switchingCore = false;
  // A stop can be reported before its register snapshot is ready. Expose
  // the same counter the command dispatcher checks, without publishing samples.
  readonly pendingControls = createStore<number>(() => 0);
  get controlPending() { return this.pendingControls.getState(); }
  set controlPending(count: number) { this.pendingControls.setState(count); }
  controlEpoch = 0;
  get backgroundPaused() {
    return this.executingStep || this.controlPending > 0;
  }

  liveWritePending = false;
  liveWriteRevision = 0;
  liveSequence = 0;
  lastLivePublish = 0;
  streamLayout = scopeLayout([]);
  streamWatches: ReturnType<typeof blankSnapshot>['watchVariables'] = [];
  get scopeRecording() { return this.sampleMetrics.recording; }
  sampleMetrics: { recording?: ScopeRecording; seq: number | undefined; gaps: number; late: number; syncTimer?: ReturnType<typeof setTimeout> } = {
    seq: undefined,
    gaps: 0,
    late: 0,
  };

  // Preview, pending publication and raw pages always belong to one capture.
  // An export already in progress pins its own pages until its reader closes.
  resetScope(periodUs?: number, keepChannels = false) {
    const metrics = this.sampleMetrics;
    clearTimeout(metrics.syncTimer);
    metrics.recording?.dispose();
    this.sampleMetrics = { seq: undefined, gaps: 0, late: 0 };
    this.waveformRing.clear(periodUs);
    if (!keepChannels) {
      this.streamWatches = [];
      this.streamLayout = scopeLayout([]);
    }
  }

  resetSnapshotCache(elf: ParsedElfImage): WorkbenchSnapshot {
    this.liveSequence = 0;
    this.snapshotCache = new WorkbenchSnapshot(elf);
    return this.snapshotCache;
  }

  recordPcSample(pcAddr: number, elfImg: ParsedElfImage, cycle = 0): InstructionTraceEntry {
    const cleanPc = (pcAddr & ~1) >>> 0;
    let bestSym: ElfSymbol | null = null;
    for (const s of elfImg.symbols) {
      if (s.type !== 'FUNC' && s.type !== 'NOTYPE') continue;
      if (s.name.startsWith('$xrv')) continue;
      const start = (s.value & ~1) >>> 0;
      const end = start + Math.max(4, s.size || 64);
      if (cleanPc >= start && cleanPc < end) {
        if (!bestSym || start > ((bestSym.value & ~1) >>> 0)) {
          bestSym = s;
        }
      }
    }
    const rawName = bestSym ? bestSym.name : `0x${cleanPc.toString(16).padStart(8, '0')}`;
    const demangled = bestSym ? demangleCppSymbol(bestSym.name) : rawName;
    const fnAddr = bestSym ? (bestSym.value & ~1) >>> 0 : cleanPc;
    const key = `${rawName}@${fnAddr.toString(16)}`;
    const existing = this.pcSampleCounts.get(key);
    if (existing) {
      existing.samples += 1;
    } else {
      this.pcSampleCounts.set(key, {
        functionName: rawName,
        demangledName: demangled,
        address: fnAddr,
        samples: 1,
      });
    }

    const insn = instructionAt(elfImg.instructions, cleanPc, true);
    // Only count mapped instructions. Both coverage displays use the map size.
    if (insn) this.coverageMap.set(cleanPc, (this.coverageMap.get(cleanPc) ?? 0) + 1);
    return {
      seq: this.traceSeq++,
      address: cleanPc,
      cycle,
      mnemonic: insn?.mnemonic ?? 'insn',
      operands: insn?.operands ?? '',
      symbolName: bestSym ? demangled : undefined,
    };
  }

  computeProfilingHotspots(): {
    profilingHotspots: ProfilingHotspot[];
    profilingTotalSamples: number;
  } {
    const entries = Array.from(this.pcSampleCounts.values());
    const total = entries.reduce((acc, e) => acc + e.samples, 0);
    if (total === 0) return { profilingHotspots: [], profilingTotalSamples: 0 };
    entries.sort((a, b) => b.samples - a.samples);
    const hotspots: ProfilingHotspot[] = entries.slice(0, 40).map((e) => ({
      functionName: e.functionName,
      demangledName: e.demangledName,
      address: e.address,
      samples: e.samples,
      percent: (e.samples / total) * 100,
    }));
    return { profilingHotspots: hotspots, profilingTotalSamples: total };
  }
}

export const telemetryBus = new TelemetryBus();
