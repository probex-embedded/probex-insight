// SPDX-License-Identifier: BSD-3-Clause
export const PROBEX_USB_VID = 0x34b7;
export const PROBEX_USB_PID = 0x8003;
export const PROBEX_USB_INTERFACE = 0;
export const PROBEX_EP_OUT = 0x02;
export const PROBEX_EP_IN = 0x81;
export const PROBEX_EP_OUT_NUM = 2;
export const PROBEX_EP_IN_NUM = 1;

export const PROBEX_PROTOCOL_MAJOR = 2;
export const PROBEX_PROTOCOL_MINOR = 0;
export const PROBEX_HEADER_BYTES = 8;
export const PROBEX_MAX_PAYLOAD_BYTES = 8180;
export const PROBEX_MAX_FRAME_BYTES = 8188;

export enum ProbeXTunnel {
  Control = 0x00,
  RiscvDebug = 0x01,
  RawJtag = 0x02,
  ArmCoreSight = 0x03,
  WchDirect = 0x04,
  RawCjtag = 0x05,
  Spi = 0x11,
  Gpio = 0x12,
}

export const PROBEX_TUNNEL_NAMES: Record<number, string> = {
  [ProbeXTunnel.Control]: 'Control',
  [ProbeXTunnel.RiscvDebug]: 'RISC-V Debug',
  [ProbeXTunnel.RawJtag]: 'Raw JTAG',
  [ProbeXTunnel.ArmCoreSight]: 'Arm CoreSight',
  [ProbeXTunnel.WchDirect]: 'WCH Direct',
  [ProbeXTunnel.RawCjtag]: 'Raw cJTAG',
  [ProbeXTunnel.Spi]: 'SPI',
  [ProbeXTunnel.Gpio]: 'GPIO',
};

export const ProbeXFlags = {
  TYPE_MASK: 0x03,
  REQ: 0x00,
  RESP: 0x01,
  EVENT: 0x02,
  STREAM: 0x03,
  ERROR: 0x04,
  MORE: 0x08,
  RESP_ERROR: 0x05,
  STREAM_MORE: 0x0b,
  STREAM_ERROR: 0x07,
} as const;

export enum ProbeXStatus {
  OK = 0x00,
  UNSUPPORTED_OPCODE = 0x01,
  INVALID_ARGUMENT = 0x02,
  INVALID_STATE = 0x03,
  BUSY = 0x04,
  TIMEOUT = 0x05,
  CANCELLED = 0x06,
  RESOURCE_CONFLICT = 0x07,
  IO_FAULT = 0x08,
  LENGTH_MISMATCH = 0x09,
  NOT_CONFIGURED = 0x0a,
  SAFETY_INTERLOCK = 0x0b,
  OVERFLOW = 0x0c,
  UNAVAILABLE = 0x0d,
  VERSION_MISMATCH = 0x0e,
  INTERNAL_FAULT = 0x0f,
}

export const PROBEX_STATUS_NAMES: Record<number, string> = {
  [ProbeXStatus.OK]: 'OK',
  [ProbeXStatus.UNSUPPORTED_OPCODE]: 'UNSUPPORTED_OPCODE',
  [ProbeXStatus.INVALID_ARGUMENT]: 'INVALID_ARGUMENT',
  [ProbeXStatus.INVALID_STATE]: 'INVALID_STATE',
  [ProbeXStatus.BUSY]: 'BUSY',
  [ProbeXStatus.TIMEOUT]: 'TIMEOUT',
  [ProbeXStatus.CANCELLED]: 'CANCELLED',
  [ProbeXStatus.RESOURCE_CONFLICT]: 'RESOURCE_CONFLICT',
  [ProbeXStatus.IO_FAULT]: 'IO_FAULT',
  [ProbeXStatus.LENGTH_MISMATCH]: 'LENGTH_MISMATCH',
  [ProbeXStatus.NOT_CONFIGURED]: 'NOT_CONFIGURED',
  [ProbeXStatus.SAFETY_INTERLOCK]: 'SAFETY_INTERLOCK',
  [ProbeXStatus.OVERFLOW]: 'OVERFLOW',
  [ProbeXStatus.UNAVAILABLE]: 'UNAVAILABLE',
  [ProbeXStatus.VERSION_MISMATCH]: 'VERSION_MISMATCH',
  [ProbeXStatus.INTERNAL_FAULT]: 'INTERNAL_FAULT',
};

export function statusName(code: number): string {
  return PROBEX_STATUS_NAMES[code] ?? `ERR_0x${code.toString(16).padStart(2, '0')}`;
}

export const PROBEX_HSLINK_PRO_PROFILE_ID = 3;
export const PROBEX_OB_PROFILE_ID = 4;
export const PROBEX_LITE_PROFILE_ID = 6;
export const PROBEX_ETHERNET_PROFILE_ID = 7;
export const PROBEX_PICO1_PROFILE_ID = 8;
export const PROBEX_PA6_PROFILE_ID = 18;
export const PROBEX_BOARD_PROFILES: Record<number, string> = {
  1: 'HPM5301EVK Lite',
  2: 'HPM5300EVK',
  [PROBEX_HSLINK_PRO_PROFILE_ID]: 'HSLink Pro v1.2.1',
  [PROBEX_OB_PROFILE_ID]: 'ProbeX OB',
  5: 'ProbeX PLUS',
  [PROBEX_LITE_PROFILE_ID]: 'ProbeX Lite',
  [PROBEX_ETHERNET_PROFILE_ID]: 'ProbeX Ethernet',
  [PROBEX_PICO1_PROFILE_ID]: 'ProbeX Pico 1',
  [PROBEX_PA6_PROFILE_ID]: 'ProbeX MCU-Link PA6',
};

export enum ProbeXControlOp {
  HELLO = 0x01,
  ENUM_TUNNELS = 0x02,
  GET_LIMITS = 0x05,
  GET_FIRMWARE_INFO = 0x0b,
  ENUM_DEBUG_TRANSPORTS = 0x20,
  CONFIGURE = 0x21,
  STATUS = 0x22,
  RELEASE = 0x23,
  ELECTRICAL = 0x27,
  GET_NATIVE_DEBUG_CAPS = 0x2a,
}

export enum ProbeXDebugTransportKind {
  RiscvJtag = 1,
  RiscvCjtag = 2,
  ArmSwd = 3,
  ArmJtag = 4,
  WchSdi = 5,
  WchRvswd = 6,
}

export const PROBEX_TRANSPORT_KIND_META: Record<
  ProbeXDebugTransportKind,
  { name: string; shortName: string; arch: 'RISCV_RV32' | 'ARM_CORTEX_M'; usesControlConfigure: boolean }
> = {
  [ProbeXDebugTransportKind.RiscvJtag]: {
    name: 'RISC-V JTAG',
    shortName: 'RV-JTAG',
    arch: 'RISCV_RV32',
    usesControlConfigure: true,
  },
  [ProbeXDebugTransportKind.RiscvCjtag]: {
    name: 'RISC-V cJTAG',
    shortName: 'RV-cJTAG',
    arch: 'RISCV_RV32',
    usesControlConfigure: true,
  },
  [ProbeXDebugTransportKind.ArmSwd]: {
    name: 'Arm SWD',
    shortName: 'Arm-SWD',
    arch: 'ARM_CORTEX_M',
    usesControlConfigure: false,
  },
  [ProbeXDebugTransportKind.ArmJtag]: {
    name: 'Arm JTAG',
    shortName: 'Arm-JTAG',
    arch: 'ARM_CORTEX_M',
    usesControlConfigure: false,
  },
  [ProbeXDebugTransportKind.WchSdi]: {
    name: 'WCH SDI',
    shortName: 'WCH-SDI',
    arch: 'RISCV_RV32',
    usesControlConfigure: true,
  },
  [ProbeXDebugTransportKind.WchRvswd]: {
    name: 'WCH RVSWD',
    shortName: 'WCH-RVSWD',
    arch: 'RISCV_RV32',
    usesControlConfigure: true,
  },
};

export enum ProbeXVoltagePreset {
  V3_3 = 0,
  V1_8 = 1,
  V5_0 = 2,
  V1_2 = 3,
  V2_5 = 4,
  Auto = 5,
}

export const PROBEX_VOLTAGE_PRESET_LABELS: Record<ProbeXVoltagePreset, string> = {
  [ProbeXVoltagePreset.V3_3]: '3.3V',
  [ProbeXVoltagePreset.V1_8]: '1.8V',
  [ProbeXVoltagePreset.V5_0]: '5.0V',
  [ProbeXVoltagePreset.V1_2]: '1.2V',
  [ProbeXVoltagePreset.V2_5]: '2.5V',
  [ProbeXVoltagePreset.Auto]: 'Auto (VTref)',
};

export enum ProbeXRiscvOp {
  GET_INTERFACE_INFO = 0x01,
  DMI_READ = 0x03,
  GET_DM_INFO = 0x05,
  SELECT_HART = 0x06,
  GET_HART_STATUS = 0x07,
  HALT = 0x08,
  RESUME = 0x09,
  STEP = 0x0a,
  RESET_HART = 0x0b,
  WAIT_HART_STOP = 0x0c,
  WRITE_REGISTER = 0x11,
  READ_MEMORY = 0x12,
  WRITE_MEMORY = 0x13,
  CANCEL_MEMORY_STREAM = 0x16,
  READ_REGISTERS_BATCH = 0x1c,
  WRITE_REGISTERS_BATCH = 0x1d,
  READ_MEMORY_PROGBUF = 0x1e,
  WRITE_MEMORY_PROGBUF = 0x1f,
  READ_MEMORY_SBA = 0x27,
  WRITE_MEMORY_SBA = 0x28,
  RESET_TRANSACTION = 0x2c,
  PERIODIC_REGION_DUMP = 0x2d,
  FENCE_I = 0x30,
  RTT_READ_UP_SBA = 0x31,
  RTT_WRITE_DOWN_SBA = 0x38,
  CSR_BATCH = 0x39,
  RV32_NATIVE = 0x3a,
  DM_READV = 0x3b,
  STOP_SNAPSHOT = 0x3c,
  DM_WALK = 0x3d,
  WAIT_STOP_SNAPSHOT = 0x3e,
}

export enum ProbeXArmOp {
  PROBE_SWD = 0x01,
  TRANSFER_SWD = 0x02,
  MEM_READ = 0x03,
  MEM_WRITE = 0x04,
  NRESET = 0x05,
  ATTACH_JTAG = 0x06,
  PERIODIC_DUMP = 0x07,
  RTT = 0x08,
  CORE_REGISTER_BATCH = 0x09,
  GET_DFP_CAPS = 0x0a,
  EXECUTE_DAP_BATCH = 0x0b,
  NATIVE_DEBUG = 0x0e,
  STRICT_DUMP = 0x0f,
  SAMPLE_STREAM = 0x10,
  SWO = 0x11,
}

export enum ProbeXWchOp {
  READ_REG = 0x01,
  WRITE_REG = 0x02,
}

// ============================================================================
// Common 8-Byte Frame Codec (§2.2)
// ============================================================================

export interface ProbeXFrame {
  tunnelId: number;
  flags: number;
  tag: number;
  opcode: number;
  aux: number;
  payload: Uint8Array;
}

// The error-only SWD extension shares opcodes with ordinary memory and
// register replies. An empty body or an older reply cannot prove ACK 000.
function swdFailureDetail(frame: ProbeXFrame): string {
  const { tunnelId, opcode, aux, payload } = frame;
  if (tunnelId !== ProbeXTunnel.ArmCoreSight || aux !== ProbeXStatus.IO_FAULT ||
      (opcode !== ProbeXArmOp.MEM_READ && opcode !== ProbeXArmOp.MEM_WRITE &&
       opcode !== ProbeXArmOp.CORE_REGISTER_BATCH)) return '';
  if (payload.length !== 4 || payload[0] !== 0x53 || payload[1] !== 1) return '';
  const request = payload[2]!, ack = payload[3]!;
  if (request > 0x1f || ![0, 3, 5, 6, 7].includes(ack)) return '';
  const hex = (value: number) => '0x' + value.toString(16).padStart(2, '0');
  return ` · SWD request ${hex(request)}, ACK ${hex(ack)}`;
}

export class ProbeXResponseError extends Error {
  constructor(readonly frame: ProbeXFrame) {
    super(`ProbeX error ${statusName(frame.aux)} (tunnel=0x${frame.tunnelId.toString(16)} op=0x${frame.opcode.toString(16)})${swdFailureDetail(frame)}`);
  }
}

export function encodeProbeXFrame(frame: ProbeXFrame): Uint8Array {
  const payloadLen = frame.payload.byteLength;
  if (payloadLen > PROBEX_MAX_PAYLOAD_BYTES) {
    throw new Error(
      `ProbeX payload (${payloadLen} B) exceeds V2.0 limit (${PROBEX_MAX_PAYLOAD_BYTES} B)`
    );
  }
  const out = new Uint8Array(PROBEX_HEADER_BYTES + payloadLen);
  const dv = new DataView(out.buffer);
  dv.setUint8(0, frame.tunnelId & 0xff);
  dv.setUint8(1, frame.flags & 0x0f);
  dv.setUint16(2, frame.tag & 0xffff, true);
  dv.setUint16(4, payloadLen & 0xffff, true);
  dv.setUint8(6, frame.opcode & 0xff);
  dv.setUint8(7, frame.aux & 0xff);
  if (payloadLen > 0) {
    out.set(frame.payload, PROBEX_HEADER_BYTES);
  }
  return out;
}

export function decodeProbeXFrame(bytes: Uint8Array): ProbeXFrame | null {
  if (bytes.byteLength < PROBEX_HEADER_BYTES) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tunnelId = dv.getUint8(0);
  const flags = dv.getUint8(1);
  const tag = dv.getUint16(2, true);
  const payloadLen = dv.getUint16(4, true);
  const opcode = dv.getUint8(6);
  const aux = dv.getUint8(7);
  if (payloadLen > PROBEX_MAX_PAYLOAD_BYTES || bytes.byteLength !== PROBEX_HEADER_BYTES + payloadLen) return null;
  const payload = bytes.slice(PROBEX_HEADER_BYTES, PROBEX_HEADER_BYTES + payloadLen);
  return { tunnelId, flags, tag, opcode, aux, payload };
}

export function isSessionFaultFrame(frame: ProbeXFrame): boolean {
  return (
    frame.tunnelId === ProbeXTunnel.Control &&
    frame.flags === ProbeXFlags.RESP_ERROR &&
    frame.tag === 0 &&
    frame.opcode === 0 &&
    frame.aux === ProbeXStatus.LENGTH_MISMATCH
  );
}

export function formatHexPreview(bytes: Uint8Array, maxBytes = 24): string {
  const len = Math.min(bytes.byteLength, maxBytes);
  const parts: string[] = [];
  for (let i = 0; i < len; i++) {
    parts.push(bytes[i]!.toString(16).padStart(2, '0'));
  }
  return bytes.byteLength > maxBytes
    ? `${parts.join(' ')} … (+${bytes.byteLength - maxBytes}B)`
    : parts.join(' ');
}

export function describeProbeXFrame(frame: ProbeXFrame): string {
  const tunnel = PROBEX_TUNNEL_NAMES[frame.tunnelId] ?? `T0x${frame.tunnelId.toString(16)}`;
  const kindBits = frame.flags & ProbeXFlags.TYPE_MASK;
  const typeStr =
    kindBits === ProbeXFlags.REQ
      ? 'REQ'
      : kindBits === ProbeXFlags.RESP
      ? frame.flags & ProbeXFlags.ERROR
        ? 'RESP|ERR'
        : 'RESP'
      : kindBits === ProbeXFlags.STREAM
      ? frame.flags & ProbeXFlags.MORE
        ? 'STREAM|MORE'
        : frame.flags & ProbeXFlags.ERROR
        ? 'STREAM|ERR'
        : 'STREAM'
      : 'EVENT';
  const opHex = `0x${frame.opcode.toString(16).padStart(2, '0')}`;
  const auxInfo =
    kindBits === ProbeXFlags.REQ ? `aux=${frame.aux}` : statusName(frame.aux);
  return `${tunnel} ${typeStr} op=${opHex} tag=${frame.tag} len=${frame.payload.byteLength} [${auxInfo}]`;
}

export interface PeriodicSampleRecord {
  timestampTicks: bigint;
  data: Uint8Array;
}

export function formatHzShort(hz: number): string {
  if (hz >= 1_000_000) {
    const mhz = hz / 1_000_000;
    return Number.isInteger(mhz) ? `${mhz} MHz` : `${mhz.toFixed(1)} MHz`;
  }
  return `${Math.round(hz / 1000)} kHz`;
}
