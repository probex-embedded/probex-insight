// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeArmFault, summarizeSecureFault } from '../src/engine/faultEngine';

test('SecureFault decoding only reports SFAR when SFARVALID is set', () => {
  assert.deepEqual(summarizeSecureFault((1 << 3) | (1 << 6), 0x20004000), {
    codes: ['AUVIOL', 'SFARVALID'], faultAddress: 0x20004000,
    summary: 'SecureFault: AUVIOL, SFARVALID',
  });
  const stale = summarizeSecureFault(1 << 3, 0x20004000);
  assert.equal(stale.faultAddress, undefined);
});

test('ARM fault decoder reports SecureFault flags and SFAR only when valid', () => {
  const base = {
    hfsr: 0, cfsr: 0, mmfar: 0, bfar: 0, shcsr: 0, dfsr: 0, afsr: 0,
    excReturn: 0xffffffdd,
    stackedFrame: { r0: 0, r1: 0, r2: 0, r3: 0, r12: 0, lr: 0, pc: 0x1000, xpsr: 0, sp: 0x2000 },
  };
  const report = decodeArmFault({ ...base, sfsr: (1 << 3) | (1 << 6), sfar: 0x20004000, currentSecurity: 'secure' });
  assert.equal(report.hasFault, true);
  assert.equal(report.exceptionName, 'SecureFault');
  assert.equal(report.exceptionCode, 'IPSR #7');
  assert.equal(report.faultAddress, 0x20004000);
  assert.equal(report.faultAddressLabel, 'SFAR');
  assert.equal(report.secureFault?.summary, 'SecureFault: AUVIOL, SFARVALID');
  assert.equal(report.flags.find((flag) => flag.id === 'sfsr-auviol')?.active, true);
  assert.equal(report.rootCauses[0]?.id, 'rc-arm-securefault');

  const stale = decodeArmFault({ ...base, sfsr: 1 << 3, sfar: 0x20004000 });
  assert.equal(stale.faultAddress, null);
  assert.equal(stale.faultAddressLabel, 'N/A');
  assert.equal(stale.secureFault?.faultAddress, undefined);
});
