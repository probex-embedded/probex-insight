// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import test from 'node:test';
import { snapshotStackLength } from '../src/engine/armFaultFrame';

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
