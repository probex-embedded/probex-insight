// SPDX-License-Identifier: BSD-3-Clause
import type { ArmFaultRegisters } from '../types/debugger';
import type { ProbeXSessionClient } from './probexClient';
import { armExceptionFrameLayout, classifyArmExceptionReturn } from './stackUnwinder';
import { ramPolicy } from './targetMemory';
import { targetProfile } from './targetProfile';

export function armUnwindContext(chip: string) {
  const profile = targetProfile(chip).cortexEngine;
  return profile && {
    armv8m: profile.architecture.replaceAll('-', '').startsWith('armv8'),
    trustZone: profile.trustZone === 'optional' || profile.trustZone === 'yes',
  };
}

export async function armFrameStack(
  client: Pick<ProbeXSessionClient, 'armStackBank'>, regs: Record<string, number>, context: ReturnType<typeof armUnwindContext>,
) {
  const sp = (regs.SP ?? regs.sp ?? 0) >>> 0;
  const excReturn = (regs.LR ?? regs.lr ?? 0) >>> 0;
  const frame = classifyArmExceptionReturn(excReturn, context);
  if (frame !== 'basic' && frame !== 'extended-fpu') return sp;
  const process = !!(excReturn & 4);
  if (context?.armv8m && context.trustZone) {
    return client.armStackBank(!!(excReturn & 0x40), process).catch(() => 0);
  }
  return process ? regs.PSP ?? 0 : regs.MSP ?? sp;
}

// A handler's live PC/LR are not the interrupted PC/LR. Keep SCB evidence
// even when the handler has already changed stacks or overwritten EXC_RETURN.
export async function readArmFaultFrame(
  client: Pick<ProbeXSessionClient, 'armStackBank' | 'readMemory' | 'targetId' | 'getActiveCoreIndex'>,
  regs: Record<string, number>,
  fault: Pick<ArmFaultRegisters, 'cfsr' | 'sfsr'>,
): Promise<Pick<ArmFaultRegisters, 'excReturn' | 'stackedFrame'>> {
  const chip = client.targetId;
  const context = armUnwindContext(chip) ?? { armv8m: false, trustZone: false };
  const lr = regs.LR;
  const kind = classifyArmExceptionReturn(lr ?? 0, context);
  if (lr === undefined || (kind !== 'basic' && kind !== 'extended-fpu') ||
      !((regs.xPSR ?? 0) & 0x1ff)) return { excReturn: null, stackedFrame: null };
  const unknown = { excReturn: lr, stackedFrame: null };
  // Stacking/unstacking failed or the lazy FP state is unreliable.
  if ((fault.cfsr & 0x3838) || ((fault.sfsr ?? 0) & 0xa0)) return unknown;
  const core = client.getActiveCoreIndex();
  const sp = await armFrameStack(client, regs, context);
  if (!sp || (sp & 3) || client.getActiveCoreIndex() !== core) return unknown;
  const region = ramPolicy(chip, sp, 32, core);
  if (!region) return unknown;
  const length = Math.min(region.end - sp, 0x28 + 0x68 + 4);
  if (!ramPolicy(chip, sp, length, core)) return unknown;
  const bytes = await client.readMemory(sp, length).catch(() => null);
  if (!bytes || client.getActiveCoreIndex() !== core) return unknown;
  const layout = armExceptionFrameLayout(lr, context, bytes);
  if (!layout) return unknown;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const word = (offset: number) => view.getUint32(layout.stateOffset + offset, true);
  const xpsr = word(28);
  if (!(xpsr & 0x1000000) || Boolean(xpsr & 0x1ff) === Boolean(lr & 8)) return unknown;
  return { excReturn: lr, stackedFrame: {
    r0: word(0), r1: word(4), r2: word(8), r3: word(12), r12: word(16),
    lr: word(20), pc: word(24), xpsr, sp,
  } };
}
