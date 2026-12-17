// SPDX-License-Identifier: BSD-3-Clause
import { GdbPacketLog } from '../types/debugger';

function nowTimeLabel(): string {
  const d = new Date();
  return d.toTimeString().slice(0, 8) + '.' + String(d.getMilliseconds()).padStart(3, '0');
}

export const LOCAL_GDB_BRIDGE_SCRIPT = `// probex-bridge.mjs — ProbeX Insight 本地 GDB Server (J-Link / OpenOCD) -> WebSocket 桥接脚本
// 运行前安装依赖: npm install ws
// 启动示例: node probex-bridge.mjs --gdb-port 2331 --ws-port 3333
import net from 'node:net';
import { WebSocketServer } from 'ws';

const GDB_HOST = process.env.GDB_HOST || '127.0.0.1';
const GDB_PORT = Number(process.env.GDB_PORT || 2331); // J-Link 默认 2331, OpenOCD 默认 3333
const WS_PORT  = Number(process.env.WS_PORT  || 3333);

const wss = new WebSocketServer({ port: WS_PORT });
console.log(\`[ProbeX Insight Bridge] WebSocket listening on ws://127.0.0.1:\${WS_PORT} -> GDB TCP \${GDB_HOST}:\${GDB_PORT}\`);

wss.on('connection', (ws) => {
  const tcp = net.createConnection({ host: GDB_HOST, port: GDB_PORT }, () => {
    console.log('[ProbeX Insight Bridge] Connected to local GDB Server');
  });

  tcp.on('data', (chunk) => {
    if (ws.readyState === ws.OPEN) ws.send(chunk.toString('utf8'));
  });
  tcp.on('error', (err) => {
    if (ws.readyState === ws.OPEN) ws.send(\`ERR:\${err.message}\`);
    ws.close();
  });
  tcp.on('close', () => ws.close());

  ws.on('message', (data) => {
    tcp.write(data.toString());
  });
  ws.on('close', () => tcp.destroy());
});
`;

export function createGdbLog(
  id: number,
  direction: GdbPacketLog['direction'],
  raw: string,
  summary: string
): GdbPacketLog {
  return {
    id,
    timestamp: nowTimeLabel(),
    direction,
    raw,
    summary,
  };
}

export const PROBEX_LINUX_UDEV_RULES = `# SPDX-License-Identifier: BSD-3-Clause
# ProbeX Insight — Linux udev Rules for Non-Root USB Access
# Install:
#   sudo cp 99-probex-usb.rules /etc/udev/rules.d/
#   sudo udevadm control --reload-rules && sudo udevadm trigger

# ProbeX PLUS / ProbeX OB / HSLink Pro (VID 0x34B7, PID 0x8003, WinUSB Bulk Interface)
SUBSYSTEM=="usb", ATTR{idVendor}=="34b7", ATTR{idProduct}=="8003", MODE="0666", GROUP="plugdev", TAG+="uaccess"
SUBSYSTEM=="usb", ATTR{idVendor}=="34b7", MODE="0666", GROUP="plugdev", TAG+="uaccess"

# CMSIS-DAP / DAPLink / ST-LINK / WCH-Link / J-Link fallback rules
SUBSYSTEM=="usb", ATTR{idVendor}=="0d28", ATTR{idProduct}=="0204", MODE="0666", GROUP="plugdev", TAG+="uaccess"
SUBSYSTEM=="usb", ATTR{idVendor}=="0483", ATTR{idProduct}=="3748", MODE="0666", GROUP="plugdev", TAG+="uaccess"
SUBSYSTEM=="usb", ATTR{idVendor}=="0483", ATTR{idProduct}=="374b", MODE="0666", GROUP="plugdev", TAG+="uaccess"
SUBSYSTEM=="usb", ATTR{idVendor}=="0483", ATTR{idProduct}=="374e", MODE="0666", GROUP="plugdev", TAG+="uaccess"
SUBSYSTEM=="usb", ATTR{idVendor}=="1a86", ATTR{idProduct}=="8010", MODE="0666", GROUP="plugdev", TAG+="uaccess"
SUBSYSTEM=="usb", ATTR{idVendor}=="1a86", ATTR{idProduct}=="8012", MODE="0666", GROUP="plugdev", TAG+="uaccess"
SUBSYSTEM=="usb", ATTR{idVendor}=="1366", MODE="0666", GROUP="plugdev", TAG+="uaccess"
`;
