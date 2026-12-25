// SPDX-License-Identifier: BSD-3-Clause
import type { RegisterInfo } from '../types/debugger';
import type { RegisterBitField } from '../types/debugger';
import type { ArmExecutionContext } from './armExecutionContext';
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
 * Decode only registers observable through the selected halted view. The
 * current execution security state comes from DSCSR.CDS; banked registers
 * depend on the security view used by the debug access port.
 */
export function decodeTrustZoneSnapshot(reads: TrustZoneReads): RegisterInfo[] {
  const rows: RegisterInfo[] = [];
  const auth = u32(reads.dauthstatus);
  if (auth !== undefined) {
    // Armv8-M D1.2.21: 10 means prohibited, 11 allowed. Reserved
    // encodings must not light up an enabled indicator.
    const fields = [
      ['DBGEN', 'Non-secure invasive'], ['NIDEN', 'Non-secure non-invasive'],
      ['SPIDEN', 'Secure invasive'], ['SPNIDEN', 'Secure non-invasive'],
    ] as const;
    rows.push(row('DAUTHSTATUS', auth, fields.flatMap(([name, label], index) => {
      const shift = 2 * index;
      const field = (auth >>> shift) & 3;
      return [
        { name: name + '_IMP', bitRange: String(shift + 1), value: field >>> 1, description: label + ' debug implemented' },
        { name: name + '_EN', bitRange: (shift + 1) + ':' + shift, value: Number(field === 3), description: label + ' debug allowed' },
      ];
    })));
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
        { name: 'SREGION', bitRange: '7:0', value: sauType & 0xff, description: 'Number of implemented SAU regions' },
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

/** Only expose data validated against the same halt as the core registers. */
export function executionRows(ctx: ArmExecutionContext): RegisterInfo[] {
  if (ctx.status !== 'ok') return [];
  const bytes = (...words: (number | null)[]) => {
    if (words.includes(null)) return;
    const data = new Uint8Array(words.length * 4);
    const view = new DataView(data.buffer);
    words.forEach((word, i) => view.setUint32(4 * i, word!, true));
    return data;
  };
  const rows = decodeTrustZoneSnapshot({
    dauthstatus: bytes(ctx.auth), dscsr: bytes(ctx.dscsr), aircr: bytes(ctx.aircr),
    block: ctx.secureBlock ? bytes(...ctx.secureBlock) : undefined,
  });
  for (const [name, value] of [['SPECIAL_S', ctx.specialS], ['SPECIAL_NS', ctx.specialNs]] as const) {
    if (value == null) continue;
    rows.push(row(name, value, ['PRIMASK', 'BASEPRI', 'FAULTMASK', 'CONTROL'].map((field, index) => ({
      name: field, bitRange: `${index * 8 + 7}:${index * 8}`, value: (value >>> (index * 8)) & 255, description: field,
    }))));
  }
  if (ctx.stack && ctx.limit !== null) rows.push(row(ctx.stack.replace('SP', 'SPLIM'), ctx.limit));
  if (ctx.memAp) rows.push(row('MEM_AP.NS', Number(ctx.memAp === 'non-secure')));
  if (ctx.mve !== null) rows.push(row('MVFR1.MVE', ctx.mve));
  if (ctx.loopEnabled !== null) rows.push(row('CCR.LOB', Number(ctx.loopEnabled)));
  if (ctx.physicalPc !== null) rows.push(row('FLASH_PHYSICAL_PC', ctx.physicalPc));
  if (ctx.ltpSize !== null) rows.push(row('FPSCR.LTPSIZE', ctx.ltpSize));
  if (ctx.btiPending !== null) rows.push(row('xPSR.B', Number(ctx.btiPending)));
  if (ctx.itIciEci !== null) rows.push(row('xPSR.IT_ICI_ECI', ctx.itIciEci));
  if (ctx.pacBtiControl !== null) {
    const flags = ctx.pacBtiControl;
    rows.push(row('CONTROL.PAC_BTI', flags, ['BTI_EN', 'UBTI_EN', 'PAC_EN', 'UPAC_EN'].map((name, i) =>
      ({ name, bitRange: String(i), value: bit(flags, i), description: 'CONTROL[' + (4 + i) + ']' }))));
  }
  const vpr = ctx.vpr;
  if (vpr !== null) rows.push(row('VPR', vpr, [
    { name: 'P0', bitRange: '15:0', value: vpr & 0xffff, description: 'Vector predicate' },
    { name: 'MASK01', bitRange: '19:16', value: (vpr >>> 16) & 15, description: 'VPT mask for beats 0 and 1' },
    { name: 'MASK23', bitRange: '23:20', value: (vpr >>> 20) & 15, description: 'VPT mask for beats 2 and 3' },
  ]));
  return rows;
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
