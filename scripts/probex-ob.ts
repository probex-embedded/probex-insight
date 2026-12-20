// SPDX-License-Identifier: BSD-3-Clause
// Headless stdio adapter transport for ProbeX OB and Lite HIL scripts on Linux.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import path from 'node:path';
import type { IProbeXFrameTransport } from '../src/engine/probeTypes';

const root = path.resolve(import.meta.dirname, '..');
const adapter = path.join(root, 'src-tauri/target/debug/examples/probex_ob');

class ProbeUsb implements IProbeXFrameTransport {
  readonly linkKind = 'tauri-usb';
  label = '';
  private child?: ChildProcessWithoutNullStreams;

  constructor(readonly serial: string, private readonly product: string) {}

  async open(receive: (bytes: Uint8Array) => void, disconnected: (reason?: string) => void) {
    const child = spawn(adapter, [this.serial], { cwd: root, detached: true });
    this.child = child;
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    const input = createInterface({ input: child.stdout });
    await new Promise<void>((resolve, reject) => {
      child.on('error', reject);
      child.stdin.on('error', (err) => { stderr += err.message; });
      child.on('close', (code) => {
        if (this.child !== child) return;
        this.child = undefined;
        const message = stderr.trim() || `ProbeX USB adapter exited (${code})`;
        reject(new Error(message));
        disconnected(message);
      });
      input.once('line', (line: string) => {
        this.label = String((JSON.parse(line) as { label?: unknown }).label ?? '');
        if (!this.label.includes(this.product) || !this.label.includes(this.serial)) {
          reject(new Error('Unexpected USB device: ' + this.label));
          return;
        }
        input.on('line', (raw: string) => receive(new Uint8Array(JSON.parse(raw) as number[])));
        resolve();
      });
    });
  }

  async sendFrame(bytes: Uint8Array) {
    if (!this.child) throw new Error('USB closed');
    if (!this.child.stdin.write(JSON.stringify([...bytes]) + '\n')) await once(this.child.stdin, 'drain');
  }

  async close() {
    const child = this.child;
    if (!child) return;
    this.child = undefined;
    const closed = once(child, 'close');
    child.stdin.end();
    await closed;
  }

  isOpen() { return !!this.child; }
}

export class ObUsb extends ProbeUsb {
  constructor(serial: string) {
    if (!/^PXOB-[a-zA-Z0-9]+$/.test(serial)) throw new Error('Specify an exact PXOB-… serial number');
    super(serial, 'ProbeX OB');
  }
}

export class LiteUsb extends ProbeUsb {
  constructor(serial: string) {
    if (!/^PXLITE-[a-zA-Z0-9]+$/.test(serial)) throw new Error('Specify an exact PXLITE-… serial number');
    super(serial, 'ProbeX Lite');
  }
}
