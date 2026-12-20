// SPDX-License-Identifier: BSD-3-Clause
import type { ParsedElfImage, SwoItmPacket } from '../types/debugger';
import { decodeArmSemihostingCall, decodeSwoItmStreamPartial, type DecodedSwoResult } from './swoItmDecoder';
import { instructionAt } from './instructionIndex';

let nextPacketId = 1;

function packet(kind: SwoItmPacket['kind'], port: number, text: string, timestampMs = Date.now()): SwoItmPacket {
  return { id: nextPacketId++, timestampMs, port, kind, text };
}

function packetsFromDecoded(decoded: DecodedSwoResult, timestampMs: number): SwoItmPacket[] {
  const packets: SwoItmPacket[] = [];
  for (const message of decoded.portMessages) {
    packets.push(packet('itm', message.port, message.text, timestampMs));
  }
  for (const pc of decoded.pcSamples) {
    packets.push(packet('itm', 0, `PC=0x${(pc >>> 0).toString(16).padStart(8, '0')}`, timestampMs));
  }
  for (let i = 0; i < decoded.overflowCount; i++) {
    packets.push(packet('itm', 0, '[ITM overflow]', timestampMs));
  }
  return packets;
}

/** Stateful SWO/ITM decoder that preserves packets split across byte chunks. */
export class SwoItmStreamDecoder {
  private readonly decoders = new Map<number, TextDecoder>();
  private pending = new Uint8Array(0);

  push(bytes: Uint8Array, timestampMs = Date.now()): SwoItmPacket[] {
    if (!bytes.byteLength) return [];
    const merged = new Uint8Array(this.pending.byteLength + bytes.byteLength);
    merged.set(this.pending, 0);
    merged.set(bytes, this.pending.byteLength);
    const { result, rest } = decodeSwoItmStreamPartial(merged, this.decoders);
    this.pending = new Uint8Array(rest);
    return packetsFromDecoded(result, timestampMs);
  }

  reset(): void {
    this.decoders.clear();
    this.pending = new Uint8Array(0);
  }
}

/** Decode one SWO/ITM byte chunk into console packets (stateless convenience). */
export function packetsFromSwoBytes(bytes: Uint8Array, timestampMs = Date.now()): SwoItmPacket[] {
  if (!bytes.byteLength) return [];
  return new SwoItmStreamDecoder().push(bytes, timestampMs);
}

/**
 * Capture an ARM semihosting call when the target halts on BKPT #0xAB.
 * Missing or unreadable parameter memory is reported as unhandled, never guessed.
 */
export async function semihostingPacketsForHalt(
  elf: ParsedElfImage,
  registers: Record<string, number>,
  pc: number,
  readMemory: (address: number, length: number) => Promise<Uint8Array>,
): Promise<SwoItmPacket[]> {
  if (elf.header.architecture !== 'ARM_CORTEX_M') return [];
  const clean = (pc & ~1) >>> 0;
  const instruction = instructionAt(elf.instructions, clean);
  const isBkpt = instruction?.mnemonic.toLowerCase() === 'bkpt' &&
    /0xab|171\b/i.test(instruction.operands);
  if (!isBkpt) {
    // Fallback for images without a decoded instruction at this PC.
    try {
      const bytes = await readMemory(clean, 2);
      if (bytes.byteLength < 2 || bytes[0] !== 0xab || bytes[1] !== 0xbe) return [];
    } catch {
      return [];
    }
  }
  const r0 = (registers.R0 ?? 0) >>> 0;
  const r1 = (registers.R1 ?? 0) >>> 0;
  const cache = new Map<number, Uint8Array>();
  const load = async (address: number, length: number): Promise<Uint8Array> => {
    const key = address >>> 0;
    const existing = cache.get(key);
    if (existing && existing.byteLength >= length) return existing;
    const bytes = await readMemory(key, length).catch(() => new Uint8Array());
    cache.set(key, bytes);
    return bytes;
  };
  try {
    if (r0 === 3) {
      await load(r1, 1);
    } else if (r0 === 4) {
      await load(r1, 256);
    } else if (r0 === 5) {
      const block = await load(r1, 12);
      if (block.byteLength >= 12) {
        const view = new DataView(block.buffer, block.byteOffset, block.byteLength);
        await load(view.getUint32(4, true), Math.min(1024, view.getUint32(8, true)));
      }
    }
  } catch {
    return [];
  }
  const result = decodeArmSemihostingCall(r0, r1, (address, length) => {
    const bytes = cache.get(address >>> 0);
    return bytes ? bytes.subarray(0, Math.min(length, bytes.byteLength)) : new Uint8Array();
  });
  if (!result.handled || !result.outputText) return [];
  return [packet('semihost', 0, result.outputText)];
}
