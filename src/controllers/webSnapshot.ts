// SPDX-License-Identifier: BSD-3-Clause
import { useDebugStore, useFirmwareStore, useSessionStore } from '../stores';

// Only the optional loopback preview command supplies a pairing URL. Never
// forward a request to the probe, or collect additional target memory.
export function publishStops() {
  if (location.hostname !== '127.0.0.1') return;
  const key = new URLSearchParams(location.hash.slice(1)).get('snapshot');
  if (!key || !/^[a-f0-9]{64}$/.test(key)) return;
  history.replaceState(null, '', location.pathname + location.search);
  if (!window.confirm('向本机只读 Bridge 共享暂停时的寄存器和当前内存窗口？关闭此页面即可停止。')) return;
  let busy = false;
  let ended = false;
  const publish = async () => {
    if (busy || ended) return;
    busy = true;
    try {
      const {status, snapshot, hardwareMemorySlice, waitingForStep} = useDebugStore.getState();
      const {probexSession, isFlashing, selectedChipId} = useSessionStore.getState();
      const ready = probexSession?.link === 'webusb' && probexSession.activeTransport?.arch === 'RISCV_RV32' &&
        !probexSession.streaming && !waitingForStep && !isFlashing && status === 'halted' &&
        !useFirmwareStore.getState().offlineCrashDump;
      const regs = new Map(snapshot.registers.map(row => [row.name, row.value >>> 0]));
      const values = Array.from({length: 33}, (_, i) => regs.get(i === 32 ? 'pc' : 'x' + i));
      const body = ready && values.every(v => v !== undefined) && values[32] === snapshot.pc ? {
        target: selectedChipId, registers: values, address: hardwareMemorySlice?.baseAddr ?? 0,
        memory: Array.from(hardwareMemorySlice?.data.subarray(0, 4096) ?? []),
      } : null;
      const res = await fetch('/__probex_stop', {method: 'POST', redirect: 'error',
        headers: {'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json'},
        body: JSON.stringify(body), signal: AbortSignal.timeout(1500)});
      ended = !res.ok;
    } catch { ended = true; }
    finally { busy = false; }
  };
  const timer = setInterval(() => { if (ended) clearInterval(timer); else void publish(); }, 500);
  window.addEventListener('pagehide', () => clearInterval(timer), {once: true});
}
