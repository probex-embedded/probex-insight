// SPDX-License-Identifier: BSD-3-Clause
import {
  PROBEX_EP_IN_NUM,
  PROBEX_EP_OUT_NUM,
  PROBEX_USB_INTERFACE,
  PROBEX_USB_PID,
  PROBEX_USB_VID,
} from '../probexProtocol';
import { ProbeXUsbDeviceInfo } from '../../types/debugger';
import type { ProbeXConnectionLink, IProbeXFrameTransport, TauriInternalsLike } from '../probeTypes';

// ============================================================================
// 1. Real WebUSB WinUSB Transport (VID 0x34B7, PID 0x8003, IF 0, OUT 0x02 / IN 0x81)
// ============================================================================

interface WebUsbEndpoint {
  endpointNumber: number;
  direction: 'in' | 'out';
  packetSize: number;
}
interface WebUsbAlternate {
  endpoints: WebUsbEndpoint[];
}
interface WebUsbInterface {
  interfaceNumber: number;
  alternate: WebUsbAlternate;
}
interface WebUsbConfiguration {
  interfaces: WebUsbInterface[];
}
interface WebUsbTransferInResult {
  status: 'ok' | 'stall' | 'babble';
  data?: DataView;
}
interface WebUsbDevice {
  vendorId: number;
  productId: number;
  opened: boolean;
  productName?: string;
  manufacturerName?: string;
  serialNumber?: string;
  configuration: WebUsbConfiguration | null;
  open(): Promise<void>;
  close(): Promise<void>;
  selectConfiguration(configurationValue: number): Promise<void>;
  claimInterface(interfaceNumber: number): Promise<void>;
  releaseInterface(interfaceNumber: number): Promise<void>;
  transferOut(endpointNumber: number, data: BufferSource): Promise<{ status: string; bytesWritten: number }>;
  transferIn(endpointNumber: number, length: number): Promise<WebUsbTransferInResult>;
}
interface WebUsbApi {
  getDevices?: () => Promise<WebUsbDevice[]>;
  requestDevice(options: { filters: Array<{ vendorId: number; productId?: number }> }): Promise<WebUsbDevice>;
}

/**
 * Enumerates attached ProbeX USB V2.0 probes across Tauri v2 (`nusb`) and WebUSB (`getDevices`).
 */
// An enumeration index may move to a different device after unplugging.
const webUsbKeys = new WeakMap<WebUsbDevice, string>();
let webUsbSequence = 0;
function webUsbKey(device: WebUsbDevice) {
  if (device.serialNumber) return device.serialNumber;
  if (!webUsbKeys.has(device)) webUsbKeys.set(device, `WEBUSB-${++webUsbSequence}`);
  return webUsbKeys.get(device)!;
}

export async function listProbeXUsbDevices(): Promise<ProbeXUsbDeviceInfo[]> {
  const results: ProbeXUsbDeviceInfo[] = [];

  const tauri = (window as unknown as { __TAURI_INTERNALS__?: TauriInternalsLike })
    .__TAURI_INTERNALS__;
  if (tauri && typeof tauri.invoke === 'function') {
    try {
      const nativeList = await tauri.invoke<
        Array<{
          vid: number;
          pid: number;
          serial_number: string;
          product_name: string;
          manufacturer_name: string;
        }>
      >('probex_v2_list_devices', {
        vid: PROBEX_USB_VID,
        pid: PROBEX_USB_PID,
      });
      for (const d of nativeList) {
        results.push({
          id: `tauri-${d.serial_number}`,
          source: 'tauri-usb',
          vid: d.vid,
          pid: d.pid,
          serialNumber: d.serial_number,
          productName: d.product_name,
          manufacturerName: d.manufacturer_name,
        });
      }
      return results;
    } catch {
      // fall through to WebUSB
    }
  }

  const usb = (navigator as unknown as { usb?: WebUsbApi }).usb;
  if (usb && typeof usb.getDevices === 'function') {
    try {
      const devices = await usb.getDevices();
      devices.filter(isProbeX).forEach((d) => {
        const sn = webUsbKey(d);
        results.push({
          id: `webusb-${sn}`,
          source: 'webusb',
          vid: PROBEX_USB_VID,
          pid: PROBEX_USB_PID,
          serialNumber: sn,
          productName: d.productName || 'ProbeX USB V2.0',
          manufacturerName: d.manufacturerName || 'ProbeX',
        });
      });
    } catch {
      // ignore permission errors
    }
  }

  return results;
}

/**
 * Prompts the browser's WebUSB device chooser for a ProbeX probe (must be called from a user gesture).
 */
export async function requestProbeXUsbDevice(): Promise<ProbeXUsbDeviceInfo> {
  const usb = (navigator as unknown as { usb?: WebUsbApi }).usb;
  if (!usb) {
    throw new Error('当前浏览器不支持 WebUSB，请使用 Chrome / Edge，或改用桌面端（Tauri Desktop）。');
  }
  const d = await usb.requestDevice({
    filters: [{ vendorId: PROBEX_USB_VID, productId: PROBEX_USB_PID }],
  });
  const sn = webUsbKey(d);
  return {
    id: `webusb-${sn}`,
    source: 'webusb',
    vid: PROBEX_USB_VID,
    pid: PROBEX_USB_PID,
    serialNumber: sn,
    productName: d.productName || 'ProbeX USB V2.0',
    manufacturerName: d.manufacturerName || 'ProbeX',
  };
}

function isProbeX(device: WebUsbDevice): boolean {
  return device.vendorId === PROBEX_USB_VID && device.productId === PROBEX_USB_PID;
}

interface WebUsbConnection {
  device: WebUsbDevice;
  maxPacketOut: number;
  onClosed: (reason?: string) => void;
  pump?: () => void;
}

const WEBUSB_STREAM_READ_DEPTH = 64;

export class ProbeXWebUsbTransport implements IProbeXFrameTransport {
  public readonly linkKind: ProbeXConnectionLink = 'webusb';
  public label = 'ProbeX WebUSB (34B7:8003)';
  private connection?: WebUsbConnection;
  private desiredReadDepth = 1;
  get serialNumber() {
    return this.connection && webUsbKey(this.connection.device);
  }
  private closing?: Promise<void>;
  private preferredSerialNumber?: string;
  private promptIfNotFound: boolean;

  constructor(preferredSerialNumber?: string, promptIfNotFound = true) {
    this.preferredSerialNumber = preferredSerialNumber;
    this.promptIfNotFound = promptIfNotFound;
  }

  public async open(
    onRxFrame: (bytes: Uint8Array) => void,
    onClosed: (reason?: string) => void
  ): Promise<void> {
    if (this.closing) await this.closing;
    const usb = (navigator as unknown as { usb?: WebUsbApi }).usb;
    if (!usb) {
      throw new Error('当前浏览器不支持 WebUSB，请使用 Chrome / Edge，或改用「本地 USB-WS Daemon」/「Tauri Desktop」。');
    }

    let dev: WebUsbDevice | undefined;
    if (this.preferredSerialNumber) {
      const granted = await usb.getDevices?.() ?? [];
      const matches = granted.filter(d => isProbeX(d) && webUsbKey(d) === this.preferredSerialNumber);
      if (matches.length !== 1) {
        throw Error(`无法唯一匹配已授权的 ProbeX 调试器 ${this.preferredSerialNumber}，请重新选择设备`);
      }
      dev = matches[0]!;
    } else {
      if (!this.promptIfNotFound) {
        throw new Error('WebUSB device not yet authorized');
      }
      dev = await usb.requestDevice({
        filters: [{ vendorId: PROBEX_USB_VID, productId: PROBEX_USB_PID }],
      });
    }
    await dev.open();
    if (dev.configuration === null) {
      await dev.selectConfiguration(1);
    }
    await dev.claimInterface(PROBEX_USB_INTERFACE);

    // Detect Bulk OUT maxPacketSize (512 HS / 64 FS) for ZLP rule (§2.1)
    const iface = dev.configuration?.interfaces.find(
      (i) => i.interfaceNumber === PROBEX_USB_INTERFACE
    );
    const outEp = iface?.alternate.endpoints.find(
      (ep) => ep.direction === 'out' && ep.endpointNumber === PROBEX_EP_OUT_NUM
    );
    const connection: WebUsbConnection = { device: dev, maxPacketOut: outEp?.packetSize || 512, onClosed };
    this.desiredReadDepth = 1;
    this.connection = connection;
    // Flash confirmations must identify the device actually claimed, including
    // when two probes have the same product name and USB identifiers.
    this.label = `${dev.productName || 'ProbeX USB V2.0'} · ${webUsbKey(dev)} (WebUSB 34B7:8003)`;
    void this.readLoop(connection, onRxFrame);
  }

  public setStreaming(streaming: boolean): void {
    this.desiredReadDepth = streaming ? WEBUSB_STREAM_READ_DEPTH : 1;
    if (streaming) this.connection?.pump?.();
  }

  private fail(connection: WebUsbConnection, error: unknown) {
    // IN and OUT can fail together. Invalidate this connection synchronously,
    // before notifying the client, even if the same device is reopened.
    if (this.connection !== connection) return;
    void this.close();
    connection.onClosed(error instanceof Error ? error.message : 'WebUSB disconnected');
  }

  private async readLoop(connection: WebUsbConnection, onRxFrame: (bytes: Uint8Array) => void) {
    const inFlight: Array<Promise<WebUsbTransferInResult>> = [];
    const pump = () => {
      // Keep multiple Bulk IN URBs queued during high-rate waveform streaming so UI layout/GC does not starve the probe.
      while (this.connection === connection && inFlight.length < this.desiredReadDepth) {
        const next = connection.device.transferIn(PROBEX_EP_IN_NUM, 8192);
        next.catch(() => undefined);
        inFlight.push(next);
      }
    };
    connection.pump = pump;
    try {
      while (this.connection === connection) {
        pump();
        const {status, data} = await inFlight[0]!;
        void inFlight.shift();
        if (this.connection !== connection) return;
        if (status !== 'ok') throw Error('WebUSB Bulk IN: ' + status);
        pump();
        if (data?.byteLength) onRxFrame(new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)));
      }
    } catch (error) {
      this.fail(connection, error);
    } finally {
      connection.pump = undefined;
    }
  }

  public async sendFrame(bytes: Uint8Array): Promise<void> {
    const connection = this.connection;
    if (!connection) throw Error('WebUSB device is not open');
    const write = async (data: Uint8Array<ArrayBuffer>) => {
      const {status, bytesWritten} = await connection.device.transferOut(PROBEX_EP_OUT_NUM, data);
      if (this.connection !== connection) throw Error('WebUSB session changed');
      if (status !== 'ok' || bytesWritten !== data.byteLength)
        throw Error('WebUSB Bulk OUT: ' + (status === 'ok' ? 'short write' : status));
    };
    try {
      await write(new Uint8Array(bytes));
      // §2.1 ZLP rule: terminate exact multiples of the endpoint packet size.
      if (bytes.length && bytes.length % connection.maxPacketOut === 0) await write(new Uint8Array(0));
    } catch (error) {
      this.fail(connection, error);
      throw error;
    }
  }

  public async close(): Promise<void> {
    const connection = this.connection;
    if (!connection) return this.closing;
    this.connection = undefined;
    const {device} = connection;
    this.closing = (async () => {
      // Bound releaseInterface so a pending Bulk IN transfer in Chromium/Edge
      // cannot stall close() indefinitely; device.close() aborts any remaining transfers.
      let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
      try {
        await Promise.race([
          device.releaseInterface(PROBEX_USB_INTERFACE).catch(() => undefined),
          new Promise<void>((resolve) => {
            timer = globalThis.setTimeout(resolve, 250);
          }),
        ]);
      } finally {
        if (timer !== undefined) globalThis.clearTimeout(timer);
      }
      try { await device.close(); } catch { /* already detached */ }
    })();
    await this.closing;
  }

  public isOpen(): boolean {
    return !!this.connection;
  }
}
