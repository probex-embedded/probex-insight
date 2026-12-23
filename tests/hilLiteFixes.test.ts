// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import test from 'node:test';
import { snapshotStackLength } from '../src/engine/armFaultFrame';
import { deviceCapabilities } from '../src/engine/deviceCapabilities';
import { ProbeXDebugTransportKind as Link } from '../src/engine/protocol/frame';

test('Cortex-M snapshot stack length stays inside STM32F103 SRAM at the top', () => {
  assert.equal(snapshotStackLength('ARM_CORTEX_M', 'stm32f103zet6', 0, 0x20010000), 0);
  assert.equal(snapshotStackLength('ARM_CORTEX_M', 'stm32f103zet6', 0, 0x2000ff00), 256);
  assert.equal(snapshotStackLength('ARM_CORTEX_M', 'stm32f103zet6', 0, 0x2000ff80), 128);
  assert.equal(snapshotStackLength('ARM_CORTEX_M', 'stm32f103zet6', 0, 0x20000002), 0);
  assert.equal(snapshotStackLength('ARM_CORTEX_M', 'stm32f103zet6', 0, 0x1fffff00), 0);
});

test('non-Cortex-M snapshot stack length keeps its 256-byte budget', () => {
  assert.equal(snapshotStackLength('RISCV_RV32', 'hpm5100evk', 0, 0x00001000), 256);
});

test('fixed STM32F103ZET6 profile allows Desktop GDB over SWD and JTAG', () => {
  for (const kind of [Link.ArmSwd, Link.ArmJtag]) {
    const activeTransport = {
      arch: 'ARM_CORTEX_M' as const, kind, name: kind === Link.ArmSwd ? 'Arm SWD' : 'Arm JTAG',
      clockHz: 1_000_000, generation: 1, idcodeOrDpidr: kind === Link.ArmSwd ? 0x1ba01477 : 0x3ba00477,
    };
    const session = { link: 'tauri-usb' as const, streaming: false, activeTransport };
    const caps = deviceCapabilities('stm32f103zet6', session);
    assert.equal(caps.attached, true);
    assert.equal(caps.gdb, true);
    assert.equal(caps.gdbFlash, false);
    assert.equal(deviceCapabilities('stm32f103zet6', { ...session, link: 'webusb' }).gdb, false);
    assert.equal(deviceCapabilities('stm32f103zet6', { ...session, link: 'virtual-v2' }).gdb, false);
    assert.equal(deviceCapabilities('stm32f103zet6', { ...session, streaming: true }).gdb, true);
  }
});
