// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeSecurityViewSnapshot, decodeTrustZoneSnapshot } from '../src/engine/trustZoneSnapshot';

function u32(value: number) {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, true);
  return out;
}

test('decodes observed TrustZone permissions, SAU and SecureFault state', () => {
  const block = new Uint8Array(28);
  const view = new DataView(block.buffer);
  view.setUint32(0, 3, true); // SAU enabled, ALLNS
  view.setUint32(4, 8, true); // 8 regions
  view.setUint32(20, 0x18, true); // AUVIOL + INVTRAN
  view.setUint32(24, 0x20004000, true);
  const rows = decodeTrustZoneSnapshot({
    dauthstatus: u32((1 << 4) | (1 << 5) | (1 << 0) | (1 << 1)),
    aircr: u32(1 << 13),
    block,
  });
  const byName = new Map(rows.map((row) => [row.name, row]));
  const auth = byName.get('DAUTHSTATUS')!;
  assert.equal(auth.bitFields?.find((field) => field.name === 'SPIDEN_EN')?.value, 1);
  assert.equal(auth.bitFields?.find((field) => field.name === 'NIDEN_EN')?.value, 0);
  assert.equal(byName.get('SAU_CTRL')?.bitFields?.find((field) => field.name === 'ENABLE')?.value, 1);
  assert.equal(byName.get('SAU_TYPE')?.value, 8);
  assert.equal(byName.get('SFSR')?.bitFields?.find((field) => field.name === 'AUVIOL')?.value, 1);
  assert.equal(byName.get('SFAR')?.value, 0x20004000);
  const withDscsr = new Map(decodeTrustZoneSnapshot({
    dauthstatus: u32(0),
    dscsr: u32(1 << 16),
  }).map((row) => [row.name, row]));
  assert.equal(withDscsr.get('DSCSR')?.bitFields?.find((field) => field.name === 'CDS')?.value, 1);
});

test('decodes banked Secure and Non-secure register snapshots', () => {
  const view = {
    msp: 0x20001000, psp: 0x20002000, vtor: 0x08000000,
    shcsr: 0x00070000, cfsr: 0x00020000, hfsr: 0, dfsr: 1,
    mmfar: 0x20001234, bfar: 0x40005678, afsr: 0,
  };
  const rows = decodeSecurityViewSnapshot({
    cswBefore: 0x23000052,
    currentSecurity: 'secure',
    secure: { ...view, sfsr: 0x48, sfar: 0x20004000 },
    nonSecure: { ...view, msp: 0x20003000 },
  });
  const byName = new Map(rows.map((row) => [row.name, row]));
  assert.equal(byName.get('CURRENT_SECURITY')?.value, 1);
  assert.equal(byName.get('MSP_S')?.value, 0x20001000);
  assert.equal(byName.get('MSP_NS')?.value, 0x20003000);
  assert.equal(byName.get('SFSR_S')?.value, 0x48);
  assert.equal(byName.get('SFAR_S')?.value, 0x20004000);
  assert.equal(byName.get('SFSR_NS'), undefined);
});

test('DAUTHSTATUS reports only 0b11 as allowed across all four debug fields', () => {
  for (const field of [0, 1, 2, 3]) {
    const [row] = decodeTrustZoneSnapshot({ dauthstatus: u32(field * 0x55) });
    for (const name of ['DBGEN', 'NIDEN', 'SPIDEN', 'SPNIDEN']) {
      const value = (suffix: string) => row?.bitFields?.find(f => f.name === name + suffix)?.value;
      assert.equal(value('_IMP'), Number(field >= 2));
      assert.equal(value('_EN'), Number(field === 3));
    }
  }
});
