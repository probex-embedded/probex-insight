// SPDX-License-Identifier: BSD-3-Clause
import type { RegisterInfo } from '../types/debugger';
import type { RegisterBitField } from '../types/debugger';
import type { ProbeXSessionClient } from './probexClient';
import type { CortexEngineProfile } from './targetProfile';
import type { CortexSecurityViewSnapshot } from './cortexEngine';

export interface TrustZoneReads {
  dauthstatus?: Uint8Array;
  aircr?: Uint8Array;
  block?: Uint8Array;
  dscsr?: Uint8Array;
}

function u32(bytes: Uint8Array | undefined): number | undefined {
  if (!bytes || bytes.byteLength < 4) return undefined;
  return new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true);
}

function bit(value: number, index: number): number {
  return (value >>> index) & 1;
}

function row(name: string, value: number, bitFields?: RegisterBitField[]): RegisterInfo {
  return {
    name,
    value,
    prevValue: value,
    changed: false,
    group: 'special',
    readOnly: true,
    bitFields,
  };
}

/**
 * Decode only registers that are observable through the selected halted view.
 * The current execution security state is deliberately not guessed: ARMv8-M
 * has no single generic register that reports it, and banked registers depend
 * on the security view used by the debug access port.
 */
export function decodeTrustZoneSnapshot(reads: TrustZoneReads): RegisterInfo[] {
  const rows: RegisterInfo[] = [];
  const auth = u32(reads.dauthstatus);
  if (auth !== undefined) {
    rows.push(row('DAUTHSTATUS', auth, [
      { name: 'DBGEN_IMP', bitRange: '0', value: bit(auth, 0), description: 'Non-secure invasive debug implemented' },
      { name: 'DBGEN_EN', bitRange: '1', value: bit(auth, 1), description: 'Non-secure invasive debug enabled' },
      { name: 'NIDEN_IMP', bitRange: '2', value: bit(auth, 2), description: 'Non-secure non-invasive debug implemented' },
      { name: 'NIDEN_EN', bitRange: '3', value: bit(auth, 3), description: 'Non-secure non-invasive debug enabled' },
      { name: 'SPIDEN_IMP', bitRange: '4', value: bit(auth, 4), description: 'Secure invasive debug implemented' },
      { name: 'SPIDEN_EN', bitRange: '5', value: bit(auth, 5), description: 'Secure invasive debug enabled' },
      { name: 'SPNIDEN_IMP', bitRange: '6', value: bit(auth, 6), description: 'Secure non-invasive debug implemented' },
      { name: 'SPNIDEN_EN', bitRange: '7', value: bit(auth, 7), description: 'Secure non-invasive debug enabled' },
    ]));
  }

  const aircr = u32(reads.aircr);
  if (aircr !== undefined) {
    rows.push(row('AIRCR', aircr, [
      { name: 'BFHFNMINS', bitRange: '13', value: bit(aircr, 13), description: 'BusFault/HardFault target non-secure' },
      { name: 'PRIS', bitRange: '14', value: bit(aircr, 14), description: 'Prioritize secure exceptions' },
    ]));
  }

  const dscsr = u32(reads.dscsr);
  if (dscsr !== undefined) {
    rows.push(row('DSCSR', dscsr, [
      { name: 'CDS', bitRange: '16', value: bit(dscsr, 16), description: 'Current execution security state: 1 = Secure' },
      { name: 'CDSKEY', bitRange: '17', value: bit(dscsr, 17), description: 'Writes to CDS are ignored when clear' },
    ]));
  }

  const block = reads.block;
  if (block && block.byteLength >= 28) {
    const view = new DataView(block.buffer, block.byteOffset, 28);
    const sauCtrl = view.getUint32(0, true);
    const sauType = view.getUint32(4, true);
    const sauRnr = view.getUint32(8, true);
    const sauRbar = view.getUint32(12, true);
    const sauRlar = view.getUint32(16, true);
    const sfsr = view.getUint32(20, true);
    const sfar = view.getUint32(24, true);
    rows.push(
      row('SAU_CTRL', sauCtrl, [
        { name: 'ENABLE', bitRange: '0', value: bit(sauCtrl, 0), description: 'SAU enabled' },
        { name: 'ALLNS', bitRange: '1', value: bit(sauCtrl, 1), description: 'All memory non-secure by default' },
      ]),
      row('SAU_TYPE', sauType, [
        { name: 'SREGION', bitRange: '7:0', value: sauType & 0xff, description: 'Implemented regions minus one' },
      ]),
      row('SAU_RNR', sauRnr),
      row('SAU_RBAR', sauRbar),
      row('SAU_RLAR', sauRlar),
      row('SFSR', sfsr, [
        { name: 'INVEP', bitRange: '0', value: bit(sfsr, 0), description: 'Invalid entry point' },
        { name: 'INVIS', bitRange: '1', value: bit(sfsr, 1), description: 'Invalid integrity signature' },
        { name: 'INVER', bitRange: '2', value: bit(sfsr, 2), description: 'Invalid exception return' },
        { name: 'AUVIOL', bitRange: '3', value: bit(sfsr, 3), description: 'Attribution unit violation' },
        { name: 'INVTRAN', bitRange: '4', value: bit(sfsr, 4), description: 'Invalid transition' },
        { name: 'LSPERR', bitRange: '5', value: bit(sfsr, 5), description: 'Lazy state preservation error' },
        { name: 'SFARVALID', bitRange: '6', value: bit(sfsr, 6), description: 'SFAR holds a fault address' },
        { name: 'LSERR', bitRange: '7', value: bit(sfsr, 7), description: 'Lazy state save error' },
      ]),
      row('SFAR', sfar),
    );
  }
  return rows;
}

export async function readTrustZoneSnapshotRows(
  client: Pick<ProbeXSessionClient, 'readMemory'>,
  profile: CortexEngineProfile,
): Promise<RegisterInfo[]> {
  if (profile.trustZone !== 'optional' && profile.trustZone !== 'yes') return [];
  const read = (address: number, length: number) =>
    client.readMemory(address, length).then(
      (value) => ({ ok: true as const, value }),
      () => ({ ok: false as const }),
    );
  const [dauth, aircr, block, dscsr] = await Promise.all([
    read(0xe000_efb8, 4),
    read(0xe000_ed0c, 4),
    read(0xe000_edd0, 28),
    read(0xe000_ee08, 4),
  ]);
  return decodeTrustZoneSnapshot({
    dauthstatus: dauth.ok ? dauth.value : undefined,
    aircr: aircr.ok ? aircr.value : undefined,
    block: block.ok ? block.value : undefined,
    dscsr: dscsr.ok ? dscsr.value : undefined,
  });
}

/** Decode both banked debug views captured through the halted core's AP. */
export function decodeSecurityViewSnapshot(snapshot: CortexSecurityViewSnapshot): RegisterInfo[] {
  const rows: RegisterInfo[] = [];
  if (snapshot.currentSecurity) {
    rows.push(row(
      'CURRENT_SECURITY',
      snapshot.currentSecurity === 'secure' ? 1 : 0,
      [{
        name: 'CDS',
        bitRange: '16',
        value: snapshot.currentSecurity === 'secure' ? 1 : 0,
        description: snapshot.currentSecurity === 'secure' ? 'Secure state' : 'Non-secure state',
      }],
    ));
  }
  const add = (suffix: string, view: CortexSecurityViewSnapshot['secure']) => {
    for (const [name, value] of [
      ['MSP', view.msp], ['PSP', view.psp], ['VTOR', view.vtor],
      ['SHCSR', view.shcsr], ['CFSR', view.cfsr], ['HFSR', view.hfsr],
      ['DFSR', view.dfsr], ['MMFAR', view.mmfar], ['BFAR', view.bfar], ['AFSR', view.afsr],
      ...(view.sfsr === undefined ? [] : [['SFSR', view.sfsr] as const]),
      ...(view.sfar === undefined ? [] : [['SFAR', view.sfar] as const]),
    ] as Array<readonly [string, number]>) {
      rows.push(row(`${name}_${suffix}`, value));
    }
  };
  add('S', snapshot.secure);
  add('NS', snapshot.nonSecure);
  return rows;
}
