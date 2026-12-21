// SPDX-License-Identifier: BSD-3-Clause
// SWD or JTAG / AP0 smoke test. No reset, run control, Flash or target RAM writes.
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { targetProfile } from '../src/engine/targetProfile';
import { verifyStm32F103ZET6Identity } from '../src/engine/stm32f1Loader';
import { LiteUsb } from './probex-ob';
import { ProbeXSessionClient } from '../src/engine/probexClient';
import { ProbeXDebugTransportKind as Link } from '../src/engine/probexProtocol';

const { values } = parseArgs({ options: {
  probe: { type: 'string' },
  link: { type: 'string', default: 'swd' },
  target: { type: 'string', default: 'stm32f103zet6' },
  'probe-only': { type: 'boolean' },
  clock: { type: 'string', default: '1000000' },
} });
const clock = Number(values.clock);
const usb = new LiteUsb(values.probe ?? '');
const client = new ProbeXSessionClient(usb, {
  targetChipId: () => values.target,
  onDisconnected: console.error, onWireLog() {}, onSessionUpdate() {}, onPeriodicBatch() {}, onMetricsDelta() {},
});
const hex = (word: number) => '0x' + word.toString(16).padStart(8, '0');

async function run() {
  const session = await client.connectAndDiscover();
  assert(values.link === 'swd' || values.link === 'jtag', 'Expected --link swd or jtag');
  const kind = values.link === 'jtag' ? Link.ArmJtag : Link.ArmSwd;
  const transport = session.transports.find(t => t.kind === kind);
  const { electricalCaps: caps, electricalStatus: status } = session;
  assert(transport?.available && transport.supportedFrequenciesHz.includes(clock), 'Unsupported interface or clock');
  assert(caps && status, 'Missing VTref measurement');
  console.log(usb.label, session.firmware?.version, transport.name, 'Hz', clock, 'VTref mV', status.vrefMv,
    'range', caps.minVrefMv, caps.maxVrefMv);
  if (values['probe-only']) return;
  assert(status.vrefMv >= caps.minVrefMv && status.vrefMv <= caps.maxVrefMv, 'VTref outside probe range');
  const active = await client.attachTransport(kind, clock);
  const id = active.idcodeOrDpidr;
  assert((id & 1) && id !== 0xffffffff, 'Invalid DPIDR or IDCODE');
  console.log(kind === Link.ArmSwd ? 'DPIDR' : 'IDCODE', hex(id));
  const cpuid = await client.readMemory(0xe000ed00, 4);
  assert.equal(cpuid.length, 4);
  const value = new DataView(cpuid.buffer, cpuid.byteOffset).getUint32(0, true);
  assert(value !== 0 && value !== 0xffffffff, 'Invalid CPUID');
  assert.deepEqual(await client.readMemory(0xe000ed01, 3), cpuid.slice(1));
  if (values.target === 'stm32f103zet6') {
    const profile = targetProfile(values.target).cortexM!;
    await verifyStm32F103ZET6Identity((addr, length) => client.readMemory(addr, length), profile);
    console.log('Verified STM32F103 high-density ID 0x414, 512 KiB');
  }
  const state = await client.pollTargetHalted();
  console.log('CPUID', hex(value), state.halted ? 'halted' : 'running');
  if (state.halted) {
    const regs = await client.readCoreRegisters();
    assert.equal(regs.PC, state.pc);
    assert(Number.isInteger(regs.SP) && Number.isInteger(regs.xPSR));
    console.log('PC', hex(regs.PC!), 'SP', hex(regs.SP!));
  }
}

try {
  await run();
} finally {
  await client.close();
}
console.log(values['probe-only'] ? 'PASS probe discovery only' : 'PASS ' + values.link.toUpperCase() + ' / AP0');
