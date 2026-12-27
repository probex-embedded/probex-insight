// SPDX-License-Identifier: BSD-3-Clause
import { encodeScalar } from '../engine/watchTypes';
import { telemetryBus } from '../services/telemetryBus';
import { isPopoutWindow } from '../services/windowSync';
import { useDebugStore, useSessionStore, useUiStore } from '../stores';
import type { RttLogEntry } from '../types/debugger';

const MAX_LOGS = 250;

let taskEpoch = 0;

export function getTaskEpoch(): number {
  return taskEpoch;
}

export function advanceTaskEpoch(): number {
  return ++taskEpoch;
}

export function u32ToLeBytes(val: number): Uint8Array {
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setUint32(0, val >>> 0, true);
  return buf;
}

export const encodeWatchValueBytes = encodeScalar;

export function isHardwareProbeAttached(): boolean {
  const client = telemetryBus.probexClient;
  const sess = client?.getSession();
  return Boolean(
    client && client.isConnected() && sess?.activeTransport && sess.link !== 'virtual-v2'
  );
}

export function isHardwareAttachedNow(): boolean {
  const sess = useSessionStore.getState().probexSession;
  if (isPopoutWindow()) {
    return Boolean(sess?.activeTransport);
  }
  return Boolean(sess?.activeTransport && telemetryBus.probexClient?.isConnected());
}

export function requireHardware(): void {
  useUiStore.getState().setErrorBanner('请先连接并附着实体 ProbeX。');
}

export function appendRttInfo(
  message: string,
  level: RttLogEntry['level'] = 'INFO',
  channel: RttLogEntry['channel'] = 'RTT0',
  terminalText?: string
): void {
  useDebugStore.getState().setRttLogs((prev) => [
    ...prev.slice(-(MAX_LOGS - 1)),
    {
      id: Date.now() + telemetryBus.rttSeq++,
      timestampMs: performance.now(),
      channel,
      level,
      message,
      terminalText,
    },
  ]);
}
