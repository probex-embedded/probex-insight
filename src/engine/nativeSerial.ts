// SPDX-License-Identifier: BSD-3-Clause
/**
 * Unified Serial Port client:
 * - Tauri v2 Desktop: Native OS serial ports via Rust `serialport` crate (Linux/macOS/Windows)
 * - Browser WebUI: Chromium WebSerial API fallback
 */

interface TauriInternalsLike {
  invoke: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
  transformCallback?: (cb: (payload: unknown) => void, once?: boolean) => number;
  unregisterCallback?: (id: number) => void;
}

export const rawTermios = {
  canonical: false, echo: false, icrnl: false, onlcr: false, isig: false, xonXoff: false,
};

export interface SerialPortDescriptor {
  supportsTermios: boolean;
  portName: string;
  label: string;
  vid?: number;
  pid?: number;
  product?: string;
  serialNumber?: string;
}

function getTauri(): TauriInternalsLike | null {
  const t = (window as unknown as { __TAURI_INTERNALS__?: TauriInternalsLike }).__TAURI_INTERNALS__;
  return t && typeof t.invoke === 'function' ? t : null;
}

export function isNativeSerialAvailable(): boolean {
  return getTauri() !== null;
}

export async function listNativeSerialPorts(): Promise<SerialPortDescriptor[]> {
  const tauri = getTauri();
  if (!tauri) return [];
  const raw = await tauri.invoke<
    Array<{
      port_name: string;
      supports_termios: boolean;
      label: string;
      vid: number | null;
      pid: number | null;
      product: string | null;
      serial_number: string | null;
    }>
  >('probex_serial_list');
  return raw.map((p) => ({
    portName: p.port_name,
    supportsTermios: p.supports_termios,
    label: p.label,
    vid: p.vid ?? undefined,
    pid: p.pid ?? undefined,
    product: p.product ?? undefined,
    serialNumber: p.serial_number ?? undefined,
  }));
}

export class NativeSerialSession {
  private callbackId: number | undefined;
  private openFlag = false;

  async open(
    portName: string,
    baudRate: number,
    onData: (chunk: Uint8Array) => void,
    onClose?: () => void,
    line?: typeof rawTermios
  ): Promise<string> {
    const tauri = getTauri();
    if (!tauri || !tauri.transformCallback) {
      throw new Error('当前环境不支持 Tauri 原生串口');
    }

    let next = 0;
    const queued = new Map<number, Uint8Array>();
    const id = tauri.transformCallback((event) => {
      if (this.callbackId !== id || !event || typeof event !== 'object') return;
      if ('end' in event) {
        this.unregister();
        if (this.openFlag) {
          this.openFlag = false;
          onClose?.();
        }
        return;
      }
      const { index, message } = event as { index: number; message: number[] | ArrayBuffer };
      if (!Number.isInteger(index) || index < next) return;
      queued.set(index, new Uint8Array(message));
      while (queued.has(next)) {
        onData(queued.get(next)!);
        queued.delete(next++);
      }
    });

    this.callbackId = id;
    try {
      const summary = await tauri.invoke<string>('probex_serial_open', {
        portName,
        baudRate,
        line,
        onData: `__CHANNEL__:${id}`,
      });
      this.openFlag = true;
      return summary;
    } catch (err) {
      this.unregister();
      throw err;
    }
  }

  async write(data: Uint8Array): Promise<void> {
    const tauri = getTauri();
    if (!tauri || !this.openFlag) return;
    await tauri.invoke<number>('probex_serial_write', { data: Array.from(data) });
  }

  async close(): Promise<void> {
    this.openFlag = false;
    this.unregister();
    const tauri = getTauri();
    if (tauri) {
      await tauri.invoke('probex_serial_close').catch(() => undefined);
    }
  }

  private unregister(): void {
    const tauri = getTauri();
    if (this.callbackId !== undefined) {
      tauri?.unregisterCallback?.(this.callbackId);
    }
    this.callbackId = undefined;
  }
}
