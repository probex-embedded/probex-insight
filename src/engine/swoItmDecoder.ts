// SPDX-License-Identifier: BSD-3-Clause
/**
 * ARM CoreSight SWO / ITM Binary Packet Decoder & Semihosting (`BKPT 0xAB`) Decoder
 *
 * Parses standard ARMv7-M / ARMv8-M Single Wire Output (SWO) asynchronous packets:
 *  - ITM Software Stimulus Packets (Ports 0–31, 1/2/4-byte payloads)
 *  - DWT Hardware PC Sample Packets (`0x17` + 4-byte PC)
 *  - Synchronization (`0x00...0x80`) & Overflow (`0x70`) frames
 *  - ARM Semihosting calls (`SYS_WRITEC`, `SYS_WRITE0`, `SYS_WRITE`)
 */

export interface DecodedSwoResult {
  portMessages: Array<{ port: number; text: string }>;
  pcSamples: number[];
  overflowCount: number;
}

export interface DecodedSwoPartial {
  result: DecodedSwoResult;
  /** Bytes of an incomplete trailing SWO/ITM packet to prepend to the next chunk. */
  rest: Uint8Array;
}

/**
 * Decode all complete SWO/ITM packets and return an incomplete trailing packet.
 * Sync preambles and multi-byte packets may cross serial/USB chunk boundaries.
 */
export function decodeSwoItmStreamPartial(bytes: Uint8Array, decoders?: Map<number, TextDecoder>): DecodedSwoPartial {
  const portBuffers = new Map<number, number[]>();
  const pcSamples: number[] = [];
  let overflowCount = 0;

  let i = 0;
  while (i < bytes.byteLength) {
    const start = i;
    const hdr = bytes[i++]!;

    // Sync packet: 5+ zero bytes followed by 0x80
    if (hdr === 0x00) {
      let zeros = 1;
      while (i < bytes.byteLength && bytes[i] === 0x00) {
        zeros++;
        i++;
      }
      if (i === bytes.byteLength) {
        // Wait for a possible 0x80 continuation; keep only the trailing sync zeros.
        i = Math.max(start, bytes.byteLength - 5);
        break;
      }
      if (zeros >= 5 && bytes[i] === 0x80) {
        i++;
      }
      continue;
    }

    // Overflow packet
    if (hdr === 0x70) {
      overflowCount++;
      continue;
    }

    // Local/Global timestamp or extension packet (bit 7 = 1 on continuation bytes)
    if ((hdr & 0x0f) === 0x00 || (hdr & 0x0f) === 0x04) {
      if ((hdr & 0x80) !== 0) {
        let cont = 0;
        let complete = false;
        while (i < bytes.byteLength && cont < 4) {
          const b = bytes[i++]!;
          cont++;
          if ((b & 0x80) === 0) {
            complete = true;
            break;
          }
        }
        if (!complete && i === bytes.byteLength) {
          i = start;
          break;
        }
      }
      continue;
    }

    const sizeCode = hdr & 0x03;
    const payloadLen = sizeCode === 1 ? 1 : sizeCode === 2 ? 2 : sizeCode === 3 ? 4 : 0;
    if (payloadLen === 0) {
      // Unknown/reserved header without payload: skip it as before.
      continue;
    }
    if (i + payloadLen > bytes.byteLength) {
      i = start;
      break;
    }

    const isHardwareSource = (hdr & 0x04) !== 0;
    if (!isHardwareSource) {
      // ITM Software Stimulus Packet: port = bits [7:3]
      const port = (hdr >>> 3) & 0x1f;
      let buf = portBuffers.get(port);
      if (!buf) {
        buf = [];
        portBuffers.set(port, buf);
      }
      for (let k = 0; k < payloadLen; k++) {
        buf.push(bytes[i++]!);
      }
    } else {
      // Hardware DWT source packet
      const discriminator = (hdr >>> 3) & 0x1f;
      if (discriminator === 2 && payloadLen === 4) {
        // DWT PC Sample (header 0x17)
        const pc =
          (bytes[i]! | (bytes[i + 1]! << 8) | (bytes[i + 2]! << 16) | (bytes[i + 3]! << 24)) >>> 0;
        pcSamples.push(pc);
      }
      i += payloadLen;
    }
  }

  const portMessages: Array<{ port: number; text: string }> = [];
  for (const [port, arr] of portBuffers.entries()) {
    const decoder = decoders?.get(port) ?? new TextDecoder('utf-8');
    decoders?.set(port, decoder);
    const text = decoder.decode(new Uint8Array(arr), { stream: !!decoders });
    if (text.length > 0) {
      portMessages.push({ port, text });
    }
  }

  return {
    result: { portMessages, pcSamples, overflowCount },
    rest: bytes.slice(i),
  };
}

/**
 * Decodes complete raw SWO/ITM binary bytes into per-port console strings and DWT PC samples.
 */
export function decodeSwoItmStream(bytes: Uint8Array): DecodedSwoResult {
  return decodeSwoItmStreamPartial(bytes).result;
}

/**
 * Encodes UTF-8 text into valid 1-byte ITM stimulus packets for a given port (0–31).
 */
export function encodeSwoItmText(port: number, text: string): Uint8Array {
  const utf8 = new TextEncoder().encode(text);
  const out = new Uint8Array(utf8.byteLength * 2);
  const hdr = (((port & 0x1f) << 3) | 0x01) & 0xff;
  for (let i = 0; i < utf8.byteLength; i++) {
    out[i * 2] = hdr;
    out[i * 2 + 1] = utf8[i]!;
  }
  return out;
}

/**
 * Decodes ARM Semihosting `BKPT #0xAB` calls from R0 (operation) and R1 (parameter block/pointer).
 */
export function decodeArmSemihostingCall(
  r0Op: number,
  r1Param: number,
  readMemory: (addr: number, len: number) => Uint8Array
): { opName: string; outputText?: string; handled: boolean } {
  const decoder = new TextDecoder('utf-8');
  if (r0Op === 0x03) {
    // SYS_WRITEC: R1 points to single char
    const b = readMemory(r1Param >>> 0, 1);
    return { opName: 'SYS_WRITEC', outputText: String.fromCharCode(b[0] ?? 0), handled: true };
  }
  if (r0Op === 0x04) {
    // SYS_WRITE0: R1 points to null-terminated string
    const raw = readMemory(r1Param >>> 0, 256);
    let len = 0;
    while (len < raw.byteLength && raw[len] !== 0) len++;
    return {
      opName: 'SYS_WRITE0',
      outputText: decoder.decode(raw.subarray(0, len)),
      handled: true,
    };
  }
  if (r0Op === 0x05) {
    // SYS_WRITE: R1 points to 3-word block [fd, bufPtr, len]
    const blk = readMemory(r1Param >>> 0, 12);
    if (blk.byteLength >= 12) {
      const dv = new DataView(blk.buffer, blk.byteOffset, blk.byteLength);
      const bufPtr = dv.getUint32(4, true);
      const len = Math.min(1024, dv.getUint32(8, true));
      const strBytes = readMemory(bufPtr, len);
      return {
        opName: 'SYS_WRITE',
        outputText: decoder.decode(strBytes),
        handled: true,
      };
    }
  }
  return { opName: `SEMIHOST_0x${r0Op.toString(16)}`, handled: false };
}
