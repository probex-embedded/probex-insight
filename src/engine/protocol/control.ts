// SPDX-License-Identifier: BSD-3-Clause
import {
  PROBEX_PROTOCOL_MAJOR,
  PROBEX_MAX_PAYLOAD_BYTES,
  PROBEX_TUNNEL_NAMES,
  PROBEX_BOARD_PROFILES,
  PROBEX_ETHERNET_PROFILE_ID,
  PROBEX_PICO1_PROFILE_ID,
  ProbeXDebugTransportKind,
  PROBEX_TRANSPORT_KIND_META,
  ProbeXVoltagePreset,
} from './frame';

// ============================================================================
// Control Tunnel (0x00) Payloads & Decoders (§4)
// ============================================================================

export interface ProbeXHelloInfo {
  major: number;
  minor: number;
  options: number;
  probePayloadMax: number;
  nonce: number;
  timebaseHz: number;
}

export interface ProbeXTunnelVersion {
  tunnelId: number;
  name: string;
  major: number;
  minor: number;
}

export interface ProbeXLimits {
  reqMax: number;
  respMax: number;
  maxInFlight: number;
  recommendedQueueDepth: number;
}

export interface ProbeXFirmwareInfo {
  format: number;
  profileId: number;
  profileName: string;
  board?: 'pico1' | 'pico2' | 'akalink_pro';
  version: string;
  gitSha: string;
  buildUtc: string;
  hwVersion?: string;
}

export interface ProbeXDebugTransportRecord {
  kind: ProbeXDebugTransportKind;
  name: string;
  available: boolean;
  flags: number;
  maxHz: number;
  freqBitmap: [number, number, number, number];
  supportedFrequenciesHz: number[];
}

export interface ProbeXConfigureResult {
  activeKind: number;
  mode: number;
  generation: number;
  clockHz: number;
}

export interface ProbeXElectricalCaps {
  version: number;
  flags: number;
  defaultPreset: number;
  presetMask: number;
  minVrefMv: number;
  maxVrefMv: number;
}

export interface ProbeXElectricalStatus {
  preset: ProbeXVoltagePreset;
  flags: number;
  vrefMv: number;
  ioMv: number;
}

export interface ProbeXNativeDebugCaps {
  version: number;
  cortexMLinks: number;
  rv32Links: number;
  cortexMActions: number;
  rv32Actions: number;
}

export function buildHelloPayload(hostRxMax = PROBEX_MAX_PAYLOAD_BYTES): Uint8Array {
  const buf = new Uint8Array(5);
  const dv = new DataView(buf.buffer);
  dv.setUint8(0, PROBEX_PROTOCOL_MAJOR);
  dv.setUint8(1, PROBEX_PROTOCOL_MAJOR);
  dv.setUint8(2, 0);
  dv.setUint16(3, Math.min(PROBEX_MAX_PAYLOAD_BYTES, hostRxMax), true);
  return buf;
}

export function parseHelloResponse(payload: Uint8Array): ProbeXHelloInfo {
  if (payload.byteLength < 13) {
    throw new Error(`Invalid HELLO response length: ${payload.byteLength}`);
  }
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  return {
    major: dv.getUint8(0),
    minor: dv.getUint8(1),
    options: dv.getUint8(2),
    probePayloadMax: dv.getUint16(3, true),
    nonce: dv.getUint32(5, true),
    timebaseHz: dv.getUint32(9, true),
  };
}

export function parseEnumTunnelsResponse(payload: Uint8Array): ProbeXTunnelVersion[] {
  if (payload.byteLength < 1) return [];
  const count = payload[0]!;
  const out: ProbeXTunnelVersion[] = [];
  for (let i = 0; i < count; i++) {
    const off = 1 + i * 3;
    if (off + 3 > payload.byteLength) break;
    const tunnelId = payload[off]!;
    out.push({
      tunnelId,
      name: PROBEX_TUNNEL_NAMES[tunnelId] ?? `Tunnel 0x${tunnelId.toString(16)}`,
      major: payload[off + 1]!,
      minor: payload[off + 2]!,
    });
  }
  return out;
}

export function parseLimitsResponse(payload: Uint8Array): ProbeXLimits {
  if (payload.byteLength < 6) {
    throw new Error(`Invalid GET_LIMITS response length: ${payload.byteLength}`);
  }
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  return {
    reqMax: dv.getUint16(0, true),
    respMax: dv.getUint16(2, true),
    maxInFlight: dv.getUint8(4),
    recommendedQueueDepth: dv.getUint8(5),
  };
}

export function parseFirmwareInfoResponse(
  payload: Uint8Array, label = '', transports: readonly ProbeXDebugTransportRecord[] = [],
): ProbeXFirmwareInfo {
  if (payload.byteLength < 5) {
    throw new Error(`Invalid GET_FIRMWARE_INFO length: ${payload.byteLength}`);
  }
  const format = payload[0]!;
  const profileId = payload[1]!;
  // Profile 7 is shared. Prefer USB identity, then the SWD and RVSWD
  // capabilities when a bridge has stripped the product and serial.
  let board: ProbeXFirmwareInfo['board'];
  if (profileId === PROBEX_PICO1_PROFILE_ID) board = 'pico1';
  if (profileId === PROBEX_ETHERNET_PROFILE_ID) {
    if (/\bPXPRO-|\bProbeX Pro\b/i.test(label)) board = 'akalink_pro';
    else if (/\bPXP2-|\bProbeX Pico 2\b/i.test(label)) board = 'pico2';
    else if (!/\bPXETH-|\bProbeX Ethernet\b/i.test(label) &&
             transports.some(t => t.available && t.kind === ProbeXDebugTransportKind.ArmSwd)) {
      const rv = transports.find(t => t.available && t.kind === ProbeXDebugTransportKind.WchRvswd);
      if (rv?.maxHz === 30e6) board = 'pico2';
      if (rv?.maxHz === 20e6) board = 'akalink_pro';
    }
  }
  const verLen = payload[2]!;
  const shaLen = payload[3]!;
  const utcLen = payload[4]!;
  const decoder = new TextDecoder('ascii');
  let off = 5;
  const version = decoder.decode(payload.subarray(off, off + verLen));
  off += verLen;
  const gitSha = decoder.decode(payload.subarray(off, off + shaLen));
  off += shaLen;
  const buildUtc = decoder.decode(payload.subarray(off, off + utcLen));
  off += utcLen;
  let hwVersion: string | undefined;
  if (off + 3 <= payload.byteLength) {
    hwVersion = `${payload[off]}.${payload[off + 1]}.${payload[off + 2]}`;
  }
  return {
    format,
    profileId,
    ...(board && { board }),
    profileName: board === 'pico2' ? 'ProbeX Pico 2' : board === 'akalink_pro' ? 'ProbeX Pro' :
      PROBEX_BOARD_PROFILES[profileId] ?? `ProbeX Profile #${profileId}`,
    version,
    gitSha,
    buildUtc,
    hwVersion,
  };
}

const SUB_MHZ_SLOTS_KHZ = [100, 125, 200, 250, 300, 400, 500, 600, 700, 750, 800, 900];

export function decodeFreqBitmapHz(bitmap: [number, number, number, number]): number[] {
  const freqs: number[] = [];
  const hasBit = (bit: number): boolean => {
    const wordIdx = Math.floor(bit / 32);
    const bitInWord = bit % 32;
    if (wordIdx < 0 || wordIdx >= 4) return false;
    return ((bitmap[wordIdx]! >>> bitInWord) & 1) !== 0;
  };
  // Bits 101..112 => 12 sub-MHz slots
  for (let i = 0; i < SUB_MHZ_SLOTS_KHZ.length; i++) {
    if (hasBit(101 + i)) {
      freqs.push(SUB_MHZ_SLOTS_KHZ[i]! * 1000);
    }
  }
  // Bits 1..100 => 1..100 MHz
  for (let mhz = 1; mhz <= 100; mhz++) {
    if (hasBit(mhz)) {
      freqs.push(mhz * 1_000_000);
    }
  }
  return freqs;
}

export function encodeFreqBitmapHz(freqsHz: number[]): [number, number, number, number] {
  const words: [number, number, number, number] = [0, 0, 0, 0];
  const setBit = (bit: number) => {
    const w = Math.floor(bit / 32);
    const b = bit % 32;
    if (w >= 0 && w < 4) {
      words[w] = (words[w]! | (1 << b)) >>> 0;
    }
  };
  for (const hz of freqsHz) {
    if (hz < 1_000_000) {
      const khz = Math.round(hz / 1000);
      const idx = SUB_MHZ_SLOTS_KHZ.indexOf(khz);
      if (idx >= 0) setBit(101 + idx);
    } else {
      const mhz = Math.round(hz / 1_000_000);
      if (mhz >= 1 && mhz <= 100) setBit(mhz);
    }
  }
  return words;
}

export function parseDebugTransportsResponse(payload: Uint8Array): ProbeXDebugTransportRecord[] {
  if (payload.byteLength < 4) return [];
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const count = dv.getUint8(0);
  const records: ProbeXDebugTransportRecord[] = [];
  for (let i = 0; i < count; i++) {
    const off = 4 + i * 24;
    if (off + 24 > payload.byteLength) break;
    const kind = dv.getUint8(off) as ProbeXDebugTransportKind;
    const available = dv.getUint8(off + 1) !== 0;
    const flags = dv.getUint8(off + 2);
    const maxHz = dv.getUint32(off + 4, true);
    const freqBitmap: [number, number, number, number] = [
      dv.getUint32(off + 8, true),
      dv.getUint32(off + 12, true),
      dv.getUint32(off + 16, true),
      dv.getUint32(off + 20, true),
    ];
    const supported = decodeFreqBitmapHz(freqBitmap);
    records.push({
      kind,
      name: PROBEX_TRANSPORT_KIND_META[kind]?.name ?? `Transport #${kind}`,
      available,
      flags,
      maxHz,
      freqBitmap,
      supportedFrequenciesHz: supported.length > 0 ? supported : [maxHz],
    });
  }
  return records;
}

export function buildConfigurePayload(kind: ProbeXDebugTransportKind, clockHz: number, mode = 0): Uint8Array {
  const buf = new Uint8Array(8);
  const dv = new DataView(buf.buffer);
  dv.setUint8(0, kind);
  dv.setUint8(1, mode);
  dv.setUint16(2, 0, true);
  dv.setUint32(4, clockHz >>> 0, true);
  return buf;
}

export function parseConfigureResponse(payload: Uint8Array): ProbeXConfigureResult {
  if (payload.byteLength < 12) {
    throw new Error(`Invalid CONFIGURE/STATUS response length: ${payload.byteLength}`);
  }
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  return {
    activeKind: dv.getUint8(0),
    mode: dv.getUint8(1),
    generation: dv.getUint32(4, true),
    clockHz: dv.getUint32(8, true),
  };
}

export function parseElectricalCapsResponse(payload: Uint8Array): ProbeXElectricalCaps {
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  return {
    version: dv.getUint8(0),
    flags: dv.getUint8(1),
    defaultPreset: dv.getUint8(2),
    presetMask: dv.getUint16(4, true),
    minVrefMv: dv.getUint16(6, true),
    maxVrefMv: dv.getUint16(8, true),
  };
}

export function parseElectricalStatusResponse(payload: Uint8Array): ProbeXElectricalStatus {
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  return {
    preset: dv.getUint8(0) as ProbeXVoltagePreset,
    flags: dv.getUint8(1),
    vrefMv: dv.getUint16(2, true),
    ioMv: dv.getUint16(4, true),
  };
}

export function parseElectricalSetResponse(payload: Uint8Array): { preset: ProbeXVoltagePreset; sessionReset: boolean } {
  return {
    preset: payload[0] as ProbeXVoltagePreset,
    sessionReset: (payload[1]! & 0x01) !== 0,
  };
}

export function parseNativeDebugCapsResponse(payload: Uint8Array): ProbeXNativeDebugCaps {
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  return {
    version: dv.getUint8(0),
    cortexMLinks: dv.getUint8(1),
    rv32Links: dv.getUint8(2),
    cortexMActions: dv.getUint32(4, true),
    rv32Actions: dv.getUint32(8, true),
  };
}
