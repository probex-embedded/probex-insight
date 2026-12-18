// SPDX-License-Identifier: BSD-3-Clause
import type { RadixFormat, RegisterBitField, RegisterInfo } from '../types/debugger';
import type { ProbeXSessionClient } from './probexClient';
import { targetProfile } from './targetProfile';
import { readTrustZoneSnapshotRows } from './trustZoneSnapshot';

export function decodeMstatus(val: number): RegisterBitField[] {
  return [
    { name: 'SD', bitRange: '31', value: (val >>> 31) & 1, description: 'Dirty FP/Ext state summary' },
    {
      name: 'FS',
      bitRange: '14:13',
      value: (val >>> 13) & 3,
      description: 'Floating-point unit status (3=Dirty)',
    },
    {
      name: 'MPP',
      bitRange: '12:11',
      value: (val >>> 11) & 3,
      description: 'Machine previous privilege (3=M)',
    },
    { name: 'MPIE', bitRange: '7', value: (val >>> 7) & 1, description: 'Previous machine IRQ enable' },
    { name: 'MIE', bitRange: '3', value: (val >>> 3) & 1, description: 'Global machine IRQ enable' },
  ];
}

export function decodeMisa(val: number): RegisterBitField[] {
  const letters: Array<[string, number, string]> = [
    ['I', 8, 'RV32I Base Integer'],
    ['M', 12, 'Integer Multiply/Divide'],
    ['A', 0, 'Atomic Instructions'],
    ['F', 5, 'Single-Precision FP'],
    ['D', 3, 'Double-Precision FP'],
    ['C', 2, '16-bit Compressed'],
    ['B', 1, 'Bit Manipulation (Zba/Zbb/Zbs)'],
  ];
  return letters.map(([name, bit, description]) => ({
    name,
    bitRange: `${bit}`,
    value: (val >>> bit) & 1,
    description,
  }));
}

export const coreAliases =
  'zero ra sp gp tp t0 t1 t2 s0 s1 a0 a1 a2 a3 a4 a5 a6 a7 s2 s3 s4 s5 s6 s7 s8 s9 s10 s11 t3 t4 t5 t6'.split(
    ' ',
  );
const fpAliases =
  'ft0 ft1 ft2 ft3 ft4 ft5 ft6 ft7 fs0 fs1 fa0 fa1 fa2 fa3 fa4 fa5 fa6 fa7 fs2 fs3 fs4 fs5 fs6 fs7 fs8 fs9 fs10 fs11 ft8 ft9 ft10 ft11'.split(
    ' ',
  );
const csr = {
  mstatus: 0x300,
  misa: 0x301,
  mie: 0x304,
  mtvec: 0x305,
  mepc: 0x341,
  mcause: 0x342,
  mtval: 0x343,
  mip: 0x344,
  dcsr: 0x7b0,
};

// The combined RV32 batch needs 128 request bytes and 254 response bytes.
export async function readStopRegisters(client: ProbeXSessionClient, previous: RegisterInfo[], captured?: number[]) {
  if (client.getSession()?.activeTransport?.arch === 'ARM_CORTEX_M') {
    const core = await client.readCoreRegisters();
    const last = new Map(previous.map((row) => [row.name, row]));
    const rows: RegisterInfo[] = [];
    const add = (name: string, group: RegisterInfo['group'], alias?: string) => {
      const value = core[name];
      if (value === undefined) return;
      const prior = last.get(name);
      rows.push({
        name,
        value,
        prevValue: prior?.value ?? value,
        changed: prior ? prior.value !== value : false,
        group,
        alias,
      });
    };
    for (let i = 0; i < 13; i++) add(`R${i}`, 'core');
    add('SP', 'core', 'R13');
    add('LR', 'core', 'R14');
    add('PC', 'core', 'R15');
    add('xPSR', 'special');
    add('MSP', 'special');
    add('PSP', 'special');
    add('PRIMASK', 'special');
    const engine = targetProfile(client.targetId).cortexEngine;
    if (engine) rows.push(...await readTrustZoneSnapshotRows(client, engine));
    return {
      core: { ...core, pc: ((core.PC ?? 0) & ~1) >>> 0 },
      view: { rows },
    };
  }
  const ids = Object.values(csr);
  if (captured || client.canBatchStopRegisters()) {
    const values = captured ?? await client.readRv32Registers([
      ...Array.from({ length: 32 }, (_, i) => 0x1000 + i), 0x7b1, ...ids,
    ]);
    if (values.length !== 33 + ids.length) throw Error("Incomplete RV32 stop registers");
    const core: Record<string, number> = {};
    for (let i = 0; i < 32; i++) core['x' + i] = values[i]!;
    core.pc = values[32]!;
    return { core, view: await readRegisterView(client, core, { rows: previous }, values.slice(33)) };
  }
  const core = await client.readCoreRegisters();
  return { core, view: await readRegisterView(client, core, { rows: previous }) };
}

export async function readRegisterView(
  client: Pick<ProbeXSessionClient, 'readRv32Registers'>,
  core: Record<string, number>,
  previous?: { rows: RegisterInfo[] },
  capturedCsrs?: number[],
) {
  const last = new Map(previous?.rows.map((r) => [r.name, r]));
  const rows: RegisterInfo[] = [];
  function add(name: string, value: number, group: RegisterInfo['group'], alias?: string) {
    const prior = last.get(name);
    // A changed register must render once more to clear its delta highlight.
    if (prior && !prior.changed && prior.value === value && prior.prevValue === value &&
        prior.group === group && prior.alias === alias) {
      rows.push(prior);
      return;
    }
    const prevValue = prior?.value ?? value;
    rows.push({
      name,
      value,
      group,
      alias,
      prevValue,
      changed: value !== prevValue,
      readOnly: name !== 'pc' && !(group === 'core' && /^x([1-9]|[12]\d|3[01])$/.test(name)),
      bitFields: name === 'mstatus' ? decodeMstatus(value) : name === 'misa' ? decodeMisa(value) : undefined,
    });
  }
  for (const [name, value] of Object.entries(core))
    add(name, value, name === 'pc' ? 'special' : 'core', coreAliases[Number(name.slice(1))]);
  if (!('x0' in core)) return { rows, fpNote: '当前目标不支持 RV32 寄存器读取' };
  const values = capturedCsrs ?? await client.readRv32Registers(Object.values(csr)).catch(() => []);
  if (values.length !== Object.keys(csr).length)
    return { rows, warning: 'CSR 读取失败', fpNote: '无法确认浮点状态' };
  Object.keys(csr).forEach((name, i) => add(name, values[i]!, 'special'));
  const status = values[0]!, isa = values[1]!;
  if (!(isa & 32)) return { rows, fpNote: '目标未声明 F 扩展（misa.F = 0）' };
  if (!(status & 0x6000)) return { rows, fpNote: '浮点单元未启用（mstatus.FS = 0）' };
  const fp = await client.readRv32Registers(fpAliases.map((_, i) => 0x1020 + i)).catch(() => []);
  if (fp.length !== 32) return { rows, fpNote: '调试器未能读取浮点寄存器' };
  fp.forEach((value, i) => add('f' + i, value, 'fp', fpAliases[i]));
  return { rows };
}

export function parseRegisterValue(text: string, radix: RadixFormat) {
  const raw = text.trim();
  const base = /^0x/i.test(raw) || radix === 'hex' ? 16 : radix === 'bin' ? 2 : 10;
  const valid = base === 16 ? /^(0x)?[a-f0-9]{1,8}$/i : base === 2 ? /^[01]{1,32}$/ : /^\d{1,10}$/;
  const value = parseInt(raw, base);
  return valid.test(raw) && value <= 0xffffffff ? value : undefined;
}
