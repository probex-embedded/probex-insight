// SPDX-License-Identifier: BSD-3-Clause
import { PROBEX_USB_PID, PROBEX_USB_VID } from '../engine/probexProtocol';
import type { TauriInternalsLike } from '../engine/probeTypes';
import type { ProbeXUsbDeviceInfo } from '../types/debugger';

export interface LanInterface {
  id: string;
  name: string;
  ip: string;
  cidr: string;
  scanCidr: string;
  label: string;
  isLargeNet: boolean;
}

export interface LanProbe {
  busy: boolean;
  endpoint: string;
  address: string;
  product: string;
  interfaceName: string | null;
  subnet: string | null;
}

export interface LanScanStatus {
  scanning: boolean;
  done: number;
  total: number;
  limited: boolean;
  stopped: boolean;
  error: string | null;
  found: LanProbe[];
}

const registeredLanProbes = new Map<string, ProbeXUsbDeviceInfo>();

function getTauri(): TauriInternalsLike {
  const tauri = (window as unknown as { __TAURI_INTERNALS__?: TauriInternalsLike })
    .__TAURI_INTERNALS__;
  if (!tauri || typeof tauri.invoke !== 'function') {
    throw new Error('LAN discovery requires the Desktop (Tauri) runtime');
  }
  return tauri;
}

function lanProbeToDeviceInfo(probe: LanProbe): ProbeXUsbDeviceInfo {
  return {
    id: `tauri-${probe.endpoint}`,
    source: 'tauri-usb',
    vid: PROBEX_USB_VID,
    pid: PROBEX_USB_PID,
    serialNumber: probe.endpoint,
    productName: probe.product || 'ProbeX TCP',
    networkAddress: [probe.address, probe.interfaceName].filter(Boolean).join(' · '),
    manufacturerName: 'ProbeX',
  };
}

export async function isLanProbeIdle(endpoint: string): Promise<boolean> {
  const probe = await getTauri().invoke<LanProbe>('probex_tcp_check_endpoint', { endpoint });
  return probe.endpoint === endpoint && probe.busy === false;
}

export function mergeLanProbes(list: ProbeXUsbDeviceInfo[]): ProbeXUsbDeviceInfo[] {
  if (registeredLanProbes.size === 0) return list;
  const seen = new Set(list.map((d) => d.serialNumber));
  const extras: ProbeXUsbDeviceInfo[] = [];
  for (const info of registeredLanProbes.values()) {
    if (!seen.has(info.serialNumber)) {
      seen.add(info.serialNumber);
      extras.push(info);
    }
  }
  return extras.length ? [...list, ...extras] : list;
}

export function listLanInterfaces(): Promise<LanInterface[]> {
  return getTauri().invoke<LanInterface[]>('probex_lan_interfaces');
}

export function startLanScan(interfaceId?: string): Promise<LanScanStatus> {
  return getTauri().invoke<LanScanStatus>('probex_lan_scan_start', {
    interfaceId: interfaceId && interfaceId !== 'all' ? interfaceId : null,
  });
}

export function getLanScanStatus(): Promise<LanScanStatus> {
  return getTauri().invoke<LanScanStatus>('probex_lan_scan_status');
}

export function stopLanScan(): Promise<void> {
  return getTauri().invoke<void>('probex_lan_scan_stop');
}

export async function registerTcpEndpoint(input: string, signal?: AbortSignal): Promise<ProbeXUsbDeviceInfo | undefined> {
  signal?.throwIfAborted();
  const probe = await getTauri().invoke<LanProbe>('probex_tcp_register_endpoint', { input });
  signal?.throwIfAborted();
  if (probe.busy !== false) return;
  const info = lanProbeToDeviceInfo(probe);
  registeredLanProbes.set(info.serialNumber, info);
  return info;
}
