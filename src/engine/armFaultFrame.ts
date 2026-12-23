// SPDX-License-Identifier: BSD-3-Clause
import type { ArmExecutionContext } from './armExecutionContext';
import type { ArmFaultRegisters } from '../types/debugger';
import type { ProbeXSessionClient } from './probexClient';
import { armExceptionFrameLayout, classifyArmExceptionReturn } from './stackUnwinder';
import { ramPolicy } from './targetMemory';
import { cortexDebugProfile, cortexGdbRamRanges, cortexTargetAp, targetProfile } from './targetProfile';

export function armUnwindContext(chip: string, core?: number) {
  const target = targetProfile(chip);
  const ap = cortexTargetAp(target, core);
  const profile = cortexDebugProfile(chip, ap) ?? target.cortexEngine;
  return profile && {
    armv8m: profile.architecture.replaceAll('-', '').startsWith('armv8'),
    trustZone: profile.trustZone === 'optional' || profile.trustZone === 'yes',
  };
}

// Imported RAM belongs to one AP. Clip a stack near the top of RAM or
// immediately before a Flash alias instead of falling back to a raw read.
export function armStackLength(chip: string, core: number, sp: number, maximum = 256) {
  if (!sp || (sp & 3)) return 0;
  const profile = targetProfile(chip);
  const range = cortexGdbRamRanges(profile, cortexTargetAp(profile, core))
    .find(([start, end]) => sp >= start && sp < end);
  if (!range) return 0;
  const length = Math.min(maximum, range[1] - sp) & ~3;
  return ramPolicy(chip, sp, length, core) ? length : 0;
}

// Snapshot stack reads must never cross the target RAM boundary. A legal
// full-descending SP can equal the end of RAM before the first push.
export function snapshotStackLength(architecture: string, chip: string, core: number, sp: number) {
  return architecture === 'ARM_CORTEX_M' ? armStackLength(chip, core, sp) : 256;
}

export async function armFrameStack(
  client: Pick<ProbeXSessionClient, 'armExecutionContext'>, regs: Record<string, number>, context: ReturnType<typeof armUnwindContext>,
  snapshot?: ArmExecutionContext | null,
) {
  const sp = (regs.SP ?? regs.sp ?? 0) >>> 0;
  const excReturn = (regs.LR ?? regs.lr ?? 0) >>> 0;
  if (context?.armv8m) {
    const live = snapshot === undefined ? await client.armExecutionContext().catch(() => null) : snapshot;
    if (!live || live.status !== 'ok' || !live.stackViewMatches || live.liveSp !== sp || live.lr !== excReturn ||
        live.pc !== (regs.PC ?? regs.pc) || live.xpsr !== (regs.xPSR ?? regs.xpsr)) return 0;
    return live.sp ?? 0;
  }
  const frame = classifyArmExceptionReturn(excReturn, context);
  if (frame !== 'basic' && frame !== 'extended-fpu') return sp;
  const process = !!(excReturn & 4);
  return process ? regs.PSP ?? 0 : regs.MSP ?? sp;
}

// A handler's live PC/LR are not the interrupted PC/LR. Keep SCB evidence
// even when the handler has already changed stacks or overwritten EXC_RETURN.
export async function readArmFaultFrame(
  client: Pick<ProbeXSessionClient, 'armExecutionContext' | 'readMemory' | 'targetId' | 'getActiveCoreIndex'>,
  regs: Record<string, number>,
  fault: Pick<ArmFaultRegisters, 'cfsr' | 'sfsr'>,
): Promise<Pick<ArmFaultRegisters, 'excReturn' | 'stackedFrame'>> {
  const chip = client.targetId;
  const core = client.getActiveCoreIndex();
  const context = armUnwindContext(chip, core) ?? { armv8m: false, trustZone: false };
  const lr = regs.LR;
  const kind = classifyArmExceptionReturn(lr ?? 0, context);
  if (lr === undefined || (kind !== 'basic' && kind !== 'extended-fpu') ||
      !((regs.xPSR ?? 0) & 0x1ff)) return { excReturn: null, stackedFrame: null };
  const unknown = { excReturn: lr, stackedFrame: null };
  // Stacking/unstacking failed or the lazy FP state is unreliable.
  if ((fault.cfsr & 0x103838) || ((fault.sfsr ?? 0) & 0xa0)) return unknown;
  const sp = await armFrameStack(client, regs, context);
  if (!sp || (sp & 3) || client.targetId !== chip || client.getActiveCoreIndex() !== core) return unknown;
  const region = ramPolicy(chip, sp, 32, core);
  if (!region) return unknown;
  const maxFrame = 0x28 + 0x68 + 4;
  // A fault handler may push registers before it loops. Scan upward from the
  // live SP for the hardware frame instead of assuming it starts at SP.
  const scanLimit = 0x100;
  const maxRead = maxFrame + scanLimit;
  const length = context.armv8m
    ? armStackLength(chip, core, sp, maxRead)
    : Math.min(region.end - sp, maxRead);
  if (length < 32 || !ramPolicy(chip, sp, length, core)) return unknown;
  const bytes = await client.readMemory(sp, length).catch(() => null);
  if (!bytes || client.targetId !== chip || client.getActiveCoreIndex() !== core) return unknown;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let offset = 0; offset <= scanLimit && offset + 32 <= bytes.length; offset += 4) {
    const frameSp = (sp + offset) >>> 0;
    if ((frameSp & 7) !== 0) continue;
    const layout = armExceptionFrameLayout(lr, context, bytes.subarray(offset));
    if (!layout) continue;
    const xpsr = view.getUint32(offset + layout.xpsrOffset, true);
    if (!(xpsr & 0x1000000) || Boolean(xpsr & 0x1ff) === Boolean(lr & 8)) continue;
    const word = (field: number) => view.getUint32(offset + layout.stateOffset + field, true);
    const pc = word(24);
    const lrFault = word(20);
    if ((pc & 1) !== 0 || lrFault === 0xffff_ffff) continue;
    return { excReturn: lr, stackedFrame: {
      r0: word(0), r1: word(4), r2: word(8), r3: word(12), r12: word(16),
      lr: lrFault, pc, xpsr, sp: frameSp,
    } };
  }
  return unknown;
}
