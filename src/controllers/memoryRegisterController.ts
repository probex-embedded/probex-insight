// SPDX-License-Identifier: BSD-3-Clause
import { flashAtStop, memoryPageRead } from '../engine/memoryView';
import type { ProbeXSessionClient } from '../engine/probexClient';
import { canReadSvdRegister, canWriteSvdRegister, extractFieldValue } from '../engine/svdParser';
import { ramPolicy } from '../engine/targetMemory';
import { telemetryBus } from '../services/telemetryBus';
import { dispatchPopoutRpc, inspectPopoutRam, isPopoutWindow } from '../services/windowSync';
import { useDebugStore, useFirmwareStore, useSessionStore, useUiStore } from '../stores';
import { syncHardwareSnapshotOnHalt } from './debugExecutionController';
import {
  appendRttInfo,
  getTaskEpoch,
  isHardwareProbeAttached,
  requireHardware,
  u32ToLeBytes,
} from './debugShared';
import { flashBusy, flashUncertain } from './flashPointController';

// A stop poll is asynchronous. Do not carry an edit across a reconnect,
// target switch, resumed execution or entry into offline review.
function pendingEdit(client: ProbeXSessionClient, valid?: () => boolean) {
  const epoch = telemetryBus.controlEpoch;
  const transport = client.getSession()?.activeTransport;
  const core = client.getActiveCoreIndex();
  const chip = useSessionStore.getState().selectedChipId;
  return () => {
    const session = useSessionStore.getState();
    if (
      !transport ||
      client !== telemetryBus.probexClient ||
      transport !== client.getSession()?.activeTransport ||
      core !== client.getActiveCoreIndex() ||
      chip !== session.selectedChipId ||
      epoch !== telemetryBus.controlEpoch ||
      session.isFlashing ||
      session.gdbServerStatus.clientConnected ||
      useFirmwareStore.getState().offlineCrashDump ||
      (valid && !valid())
    )
      throw Error('停机状态已改变，请重新编辑');
  };
}

export async function writeRegister(
  name: string,
  value: number,
  valid?: () => boolean,
  report: (message: string) => void = useUiStore.getState().setErrorBanner
): Promise<void> {
  const { status, snapshot } = useDebugStore.getState();
  if (dispatchPopoutRpc({ op: 'writeRegister', name, value, cycle: snapshot.cycle })) return;
  const c = telemetryBus.probexClient;
  const { offlineCrashDump } = useFirmwareStore.getState();
  if (!c || offlineCrashDump || status === 'uncertain' || status === 'running')
    return requireHardware();
  try {
    const check = pendingEdit(c, valid);
    const reg = snapshot.registers.find((r) => r.name === name || r.alias === name);
    if (!reg || reg.readOnly || !(await c.pollTargetHalted()).halted) {
      throw Error('请选择已暂停目标的可写寄存器');
    }
    check();
    if (reg.name === 'pc' && value & 1) throw Error('PC 必须按 2 字节对齐');
    await c.writeCoreRegister(reg.name, value);
    check();
    if (!(await syncHardwareSnapshotOnHalt(c))) return;
    if (
      telemetryBus.snapshotCache.getSnapshot().registers.find((r) => r.name === reg.name)?.value !==
      value >>> 0
    ) {
      throw Error('寄存器回读不一致');
    }
  } catch (err) {
    report(String(err));
  }
}

export async function writeBytes(
  addr: number,
  bytes: Uint8Array,
  valid?: () => boolean,
  report: (message: string) => void = useUiStore.getState().setErrorBanner
): Promise<void> {
  const { status, snapshot } = useDebugStore.getState();
  if (
    dispatchPopoutRpc({
      op: 'writeBytes',
      addr,
      bytes: Array.from(bytes),
      cycle: snapshot.cycle,
    })
  )
    return;
  const c = telemetryBus.probexClient;
  const { offlineCrashDump } = useFirmwareStore.getState();
  const { selectedChipId } = useSessionStore.getState();
  if (!c || status === 'uncertain' || status === 'running' || offlineCrashDump)
    return requireHardware();
  try {
    const check = pendingEdit(c, valid);
    const region = ramPolicy(selectedChipId, addr, bytes.length, c.getActiveCoreIndex());
    if (c.getSession()?.activeTransport?.arch === 'RISCV_RV32' && !region)
      throw Error('地址超出目标 RAM 范围');
    if (!(await c.pollTargetHalted()).halted) throw Error('请先暂停目标');
    check();
    const active = c.getSession()?.activeTransport;
    const rvProgbuf =
      active?.arch === 'RISCV_RV32' && c.features.progbuf && Boolean(active.rv?.progbufMethod);
    let got: Uint8Array;
    if (region && region.name !== 'ILM' && active?.arch === 'ARM_CORTEX_M' &&
        bytes.length > 0 && bytes.length <= 4096 && c.getDesktopSessionId?.()) {
      // Only plain RAM permits a predeclared write/read pair. Keep the
      // explicit validation boundary for peripherals and instruction fences.
      const [readback] = await c.memorySequence([
        { address: addr, data: bytes }, { address: addr, length: bytes.length },
      ]);
      if (!readback) throw Error('Missing RAM readback');
      got = readback;
    } else {
      await (rvProgbuf ? c.writeProgbuf(addr, bytes) : c.writeMemory(addr, bytes));
      check();
      if (region?.name === 'ILM') await c.fenceI();
      check();
      got = await (rvProgbuf ? c.readProgbuf(addr, bytes.length) : c.readMemory(addr, bytes.length));
    }
    check();
    if (bytes.some((v, i) => got[i] !== v)) throw Error('内存回读不一致');
    await syncHardwareSnapshotOnHalt(c);
  } catch (err) {
    report(String(err));
  }
}

// Pointer inspection never grants access outside known RAM.
export function inspectRam(address: number, length: number, local = false) {
  if (isPopoutWindow()) return inspectPopoutRam(address, length, local);
  return readHaltedMemory(address, length, local ? 'local' : 'ram');
}

// Only a one-shot Read button action in the main viewer may opt into MMIO.
export function readMemoryWindow(address: number, length: number, explicit = false) {
  return readHaltedMemory(address, length, explicit ? 'explicit' : 'viewer');
}

async function readHaltedMemory(
  address: number,
  length: number,
  mode: 'ram' | 'local' | 'viewer' | 'explicit'
) {
  const client = telemetryBus.probexClient;
  const transport = client?.getSession()?.activeTransport;
  if (
    !client ||
    !transport ||
    isPopoutWindow() ||
    !Number.isInteger(address) ||
    address < 0 ||
    !Number.isInteger(length) ||
    length <= 0 ||
    length > 256 ||
    address + length > 0x100000000
  )
    return;
  const chip = useSessionStore.getState().selectedChipId;
  const hart = client.getActiveCoreIndex();
  const region = ramPolicy(chip, address, length, hart);
  if (!region && mode !== 'explicit' && mode !== 'viewer') return;

  const { hardwareCallStack, selectedFrame, snapshot } = useDebugStore.getState();
  const elf = useFirmwareStore.getState().elf;
  const cache = telemetryBus.snapshotCache;
  const epoch = getTaskEpoch(),
    command = telemetryBus.controlEpoch;
  const valid = () => {
    const session = client.getSession();
    const debug = useDebugStore.getState();
    const target = useSessionStore.getState();
    if (!region && mode === 'viewer') {
      const flash = flashAtStop(target, debug.snapshot);
      if (
        !flash ||
        target.activeCoreIndex !== hart ||
        target.probexSession?.activeTransport !== transport ||
        address < flash.start ||
        address + length > flash.end
      )
        return false;
    }
    return (
      client === telemetryBus.probexClient &&
      client.isConnected() &&
      session?.activeTransport === transport &&
      !flashBusy(client) &&
      !flashUncertain(client) &&
      !session.streaming &&
      !session.targetLost &&
      !session.reconnectRequired &&
      hart === client.getActiveCoreIndex() &&
      chip === target.selectedChipId &&
      chip === client.targetId &&
      cache === telemetryBus.snapshotCache &&
      epoch === getTaskEpoch() &&
      command === telemetryBus.controlEpoch &&
      !telemetryBus.executingStep &&
      !telemetryBus.controlPending &&
      !telemetryBus.switchingCore &&
      !target.isFlashing &&
      !target.gdbServerStatus.clientConnected &&
      debug.status === 'halted' &&
      snapshot.cycle === debug.snapshot.cycle &&
      !useFirmwareStore.getState().offlineCrashDump &&
      elf === useFirmwareStore.getState().elf &&
      (mode !== 'local' ||
        (debug.hardwareCallStack === hardwareCallStack && debug.selectedFrame === selectedFrame))
    );
  };
  if (!valid()) return;
  try {
    const localRv = mode === 'local' && transport.arch === 'RISCV_RV32';
    if (localRv && !client.features.progbuf && !region?.uncached) return;
    const data = localRv
      ? await (client.features.progbuf
          ? client.readProgbuf(address, length)
          : client.readSba(address, length))
      : await client.readMemoryPage(address, length, elf.noncacheable);
    if (!valid()) return;
    if (data.length !== length) throw Error('Incomplete memory read');
    return data;
  } catch (error) {
    if (valid()) throw error;
  }
}

// A jump carries the exact byte address. Only the USB read is aligned.
export function requestHardwareMemoryPage(address: number, explicit = false): void {
  if (!Number.isInteger(address) || address < 0 || address > 0xffff_ffff) return;
  if (dispatchPopoutRpc({ op: 'requestHardwareMemoryPage', baseAddr: address })) return;
  const dbg = useDebugStore.getState();
  dbg.setMemoryFocusAddr(address);
  const client = telemetryBus.probexClient;
  if (!client) return;
  const aligned = (address & ~0xf) >>> 0;
  const target = useSessionStore.getState();
  const page = memoryPageRead(
    target.selectedChipId,
    client.getActiveCoreIndex(),
    aligned,
    (aligned & ~255) >>> 0,
    flashAtStop(target, dbg.snapshot)
  );
  if (!page && !explicit) return;
  const size = page?.length ?? Math.min(256, 0x100000000 - aligned);
  const request = { address: aligned };
  const current = () =>
    useDebugStore.getState().memoryRequest === request &&
    useDebugStore.getState().hardwareMemorySlice === null &&
    client === telemetryBus.probexClient;
  useDebugStore.setState({ hardwareMemorySlice: null, memoryRequest: request });
  void readMemoryWindow(aligned, size, !page && explicit)
    .then((bytes) => {
      if (!current()) return;
      if (!bytes) {
        useDebugStore.setState({ memoryRequest: null });
        return;
      }
      if (
        page?.writable &&
        !client.nativeSession &&
        useFirmwareStore.getState().elf.header.architecture !== 'RISCV_RV32'
      ) {
        telemetryBus.snapshotCache.cache(aligned, bytes);
      }
      dbg.setHardwareMemorySlice({
        name: page && !page.writable ? 'HW_FLASH' : 'HW_MEM',
        baseAddr: aligned,
        data: bytes,
        writable: !!page?.writable,
      });
    })
    .catch((err) => {
      if (current())
        useDebugStore.setState({ memoryRequest: { ...request, error: String(err) } });
    });
}

function svdClient() {
  const c = telemetryBus.probexClient;
  if (
    !c ||
    !isHardwareProbeAttached() ||
    useSessionStore.getState().isFlashing ||
    useFirmwareStore.getState().offlineCrashDump ||
    c.getSession()?.streaming
  )
    return null;
  return c;
}

function applySvdValues(peripheral: string, values: Map<string, number>) {
  useFirmwareStore.getState().setCustomSvd((prev) =>
    !prev
      ? prev
      : {
          ...prev,
          peripherals: prev.peripherals.map((p) =>
            p.name !== peripheral
              ? p
              : {
                  ...p,
                  registers: p.registers.map((r) => {
                    const value = values.get(r.name);
                    if (value === undefined) return r;
                    return {
                      ...r,
                      value,
                      prevValue: r.value,
                      fields: r.fields?.map((f) => ({
                        ...f,
                        value: extractFieldValue(value, f.bits),
                      })),
                    };
                  }),
                }
          ),
        }
  );
}

export function refreshPeripheralFromHardware(periphName: string, regName?: string): void {
  if (dispatchPopoutRpc({ op: 'refreshPeripheralFromHardware', periphName, regName })) return;
  const client = svdClient();
  const svd = useFirmwareStore.getState().customSvd;
  const periph = svd?.peripherals.find((p) => p.name === periphName);
  if (!client || !periph) return;
  const registers = periph.registers.filter(
    (r) => (!regName || regName === r.name) && canReadSvdRegister(r)
  );
  if (!registers.length) return;
  void client
    .readPeripheralRegisters(registers)
    .then((vals) => {
      if (svdClient() !== client || useFirmwareStore.getState().customSvd !== svd) return;
      applySvdValues(periphName, new Map(vals.map((v) => [v.name, v.value >>> 0])));
      appendRttInfo(`ProbeX refreshed ${periphName} (${vals.length} regs)`);
    })
    .catch((err) => useUiStore.getState().setErrorBanner(String(err)));
}

export function editPeripheralRegister(
  periphName: string,
  regName: string,
  newVal: number
): void {
  const { status, snapshot } = useDebugStore.getState();
  if (
    dispatchPopoutRpc({
      op: 'editPeripheralRegister',
      periphName,
      regName,
      newVal,
      cycle: snapshot.cycle,
    })
  )
    return;
  const client = svdClient();
  const svd = useFirmwareStore.getState().customSvd;
  const reg = svd?.peripherals
    .find((p) => p.name === periphName)
    ?.registers.find((r) => r.name === regName);
  if (!client || !reg || !canWriteSvdRegister(reg) || ['uncertain', 'running'].includes(status))
    return;
  void (async () => {
    const check = pendingEdit(client);
    if (!(await client.pollTargetHalted()).halted) throw Error('请先暂停目标');
    check();
    if (svdClient() !== client || useFirmwareStore.getState().customSvd !== svd) return;
    await client.writePeripheralRegister(reg.address, u32ToLeBytes(newVal >>> 0));
    const value = canReadSvdRegister(reg)
      ? (await client.readPeripheralRegisters([reg]))[0]?.value
      : newVal >>> 0;
    if (value === undefined) throw Error('Missing peripheral register readback');
    if (svdClient() !== client || useFirmwareStore.getState().customSvd !== svd) return;
    applySvdValues(periphName, new Map([[regName, value]]));
  })().catch((err) => useUiStore.getState().setErrorBanner(String(err)));
}

export function jumpToAddress(addr: number, isData = false): void {
  if (dispatchPopoutRpc({ op: 'jumpToAddress', addr, isData })) return;
  const dbg = useDebugStore.getState();
  const ui = useUiStore.getState();
  if (isData) {
    requestHardwareMemoryPage(addr >>> 0, false);
    ui.setBottomTab('memory');
    ui.setActiveView('workbench');
  } else {
    dbg.setFocusAddress(addr >>> 0);
    ui.setActiveView('workbench');
  }
}
