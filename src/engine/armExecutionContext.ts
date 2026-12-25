// SPDX-License-Identifier: BSD-3-Clause
import { webStepPlan } from './webStepPlan';

export interface ArmExecutionContext {
  reads: number[];
  status: string;
  domain: 'single' | 'secure' | 'non-secure' | null;
  bank: string | null;
  specialS?: number | null;
  specialNs?: number | null;
  stack: string | null;
  sp: number | null;
  limit: number | null;
  liveSp: number | null;
  pc: number | null;
  lr: number | null;
  xpsr: number | null;
  physicalPc: number | null;
  mve: number | null;
  loopEnabled: boolean | null;
  auth: number | null;
  dscsr: number | null;
  aircr: number | null;
  secureBlock: (number | null)[] | null;
  memAp: 'secure' | 'non-secure' | null;
  sauPc: 'secure' | 'non-secure' | 'nsc' | null;
  attribution: 'idau-unknown' | 'single' | null;
  stackViewMatches: boolean;
  vpr: number | null;
  ltpSize: number | null;
  vectorState: string | null;
  loopState: string | null;
  btiPending: boolean | null;
  itIciEci: number | null;
  pacBtiControl: number | null;
  hardwareReason: string | null;
  registerContext: boolean;
}

export async function collectArmContext(
  flash: Array<[number, number, number]>,
  read: (selectorOrAddress: number) => Promise<number>,
  check: () => void,
  readAp?: () => Promise<[number, number]>,
) {
  const samples: (number | null)[] = [];
  const native = (
    globalThis as {
      __TAURI_INTERNALS__?: { invoke?: (cmd: string, args: unknown) => Promise<ArmExecutionContext> };
    }
  ).__TAURI_INTERNALS__;
  for (;;) {
    check();
    const input = { flash, samples };
    const plan = await (native?.invoke
      ? native.invoke('arm_context_plan', { input })
      : webStepPlan<ArmExecutionContext>('arm_context_plan', input));
    check();
    if (!plan || !plan.reads.length) return plan;
    if (samples.length + plan.reads.length > 64) throw Error('Invalid Arm context plan');
    // AP_PAIR is a dedicated DAP operation, never a target memory address.
    if (plan.reads[0] === 0x100 && plan.reads[1] === 0x104 && plan.reads.length === 2) {
      const pair = await readAp?.().catch(() => null);
      check();
      samples.push(...(pair ?? [null, null]));
      continue;
    }
    for (const reg of plan.reads) {
      if (reg >= 64 && (reg < 0xe000ed00 || reg > 0xe000efff)) throw Error('Invalid context register');
      samples.push(await read(reg).catch(() => null));
      check();
    }
  }
}
