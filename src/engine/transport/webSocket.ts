// SPDX-License-Identifier: BSD-3-Clause
import type { ProbeXConnectionLink, IProbeXFrameTransport } from '../probeTypes';

// ============================================================================
// 2. Local USB-to-WebSocket Transparent Raw Frame Forwarder (WebUI)
// ============================================================================

export class ProbeXWsBridgeTransport implements IProbeXFrameTransport {
  public readonly linkKind: ProbeXConnectionLink = 'ws-usb-daemon';
  public readonly label: string;
  private url: string;
  private ws: WebSocket | null = null;
  private openFlag = false;

  constructor(url: string) {
    this.url = url.trim();
    this.label = `ProbeX USB-WS Daemon (${this.url})`;
  }

  public open(
    onRxFrame: (bytes: Uint8Array) => void,
    onClosed: (reason?: string) => void
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!/^wss?:\/\//i.test(this.url)) {
        reject(new Error('WebSocket 地址必须以 ws:// 或 wss:// 开头（例如 ws://127.0.0.1:3333）。'));
        return;
      }
      let settled = false;
      const ws = new WebSocket(this.url);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;

      const timer = window.setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            ws.close();
          } catch {
            // ignore
          }
          reject(new Error(`连接 ${this.url} 超时。请先在本地启动 probex-usb-daemon.mjs。`));
        }
      }, 4500);

      ws.onopen = () => {
        window.clearTimeout(timer);
        this.openFlag = true;
        settled = true;
        resolve();
      };

      ws.onmessage = (ev) => {
        if (ev.data instanceof ArrayBuffer) {
          onRxFrame(new Uint8Array(ev.data));
        }
      };

      ws.onerror = () => {
        window.clearTimeout(timer);
        if (!settled) {
          settled = true;
          reject(new Error(`无法连接到 ${this.url}。请确认本地已运行 probex-usb-daemon.mjs 并插入 ProbeX 硬件。`));
        }
      };

      ws.onclose = (ev) => {
        window.clearTimeout(timer);
        const wasOpen = this.openFlag;
        this.openFlag = false;
        this.ws = null;
        if (wasOpen) {
          onClosed(ev.reason || 'USB-WS Daemon closed');
        }
      };
    });
  }

  public async sendFrame(bytes: Uint8Array): Promise<void> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('USB-WS Daemon is not connected');
    }
    this.ws.send(new Uint8Array(bytes));
  }

  public async close(): Promise<void> {
    this.openFlag = false;
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }

  public isOpen(): boolean {
    return this.openFlag && this.ws?.readyState === WebSocket.OPEN;
  }
}
