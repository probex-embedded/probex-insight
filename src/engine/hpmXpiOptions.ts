// SPDX-License-Identifier: BSD-3-Clause

/**
 * HPMicro BootROM `xpi_nor_config_option_t` lossless bitfield codec and labels.
 * Mirrors the authoritative definition in HPM SDK / probex-solution.
 */
export const XPI_NOR_OPTION_TAG = 0xfcf90;

export interface DecodedXpiOptions {
  tag: number;
  headerReserved: number;
  words: number;
  freqOpt: number;
  misc: number;
  dummyCycles: number;
  quadEnableSeq: number;
  cmdPadsAfterInit: number;
  cmdPadsAfterPor: number;
  probeType: number;
  driveStrength: number;
  connectionSel: number;
  pinGroupSel: number;
  ioVoltage: number;
  option1Reserved: number;
}

export function decodeXpiOptions(header: number, opt0: number, opt1: number): DecodedXpiOptions {
  const h = header >>> 0;
  const o0 = opt0 >>> 0;
  const o1 = opt1 >>> 0;
  return {
    tag: h >>> 12,
    headerReserved: (h >>> 4) & 0xff,
    words: h & 0xf,
    freqOpt: o0 & 0xf,
    misc: (o0 >>> 4) & 0xf,
    dummyCycles: (o0 >>> 8) & 0xff,
    quadEnableSeq: (o0 >>> 16) & 0xf,
    cmdPadsAfterInit: (o0 >>> 20) & 0xf,
    cmdPadsAfterPor: (o0 >>> 24) & 0xf,
    probeType: (o0 >>> 28) & 0xf,
    driveStrength: o1 & 0xff,
    connectionSel: (o1 >>> 8) & 0xf,
    pinGroupSel: (o1 >>> 12) & 0xf,
    ioVoltage: (o1 >>> 16) & 0xf,
    option1Reserved: (o1 >>> 20) & 0xfff,
  };
}

export function encodeXpiOptions(d: DecodedXpiOptions): {
  header: number;
  opt0: number;
  opt1: number;
} {
  const header =
    (((d.tag & 0xfffff) << 12) | ((d.headerReserved & 0xff) << 4) | (d.words & 0xf)) >>> 0;
  const opt0 =
    ((d.freqOpt & 0xf) |
      ((d.misc & 0xf) << 4) |
      ((d.dummyCycles & 0xff) << 8) |
      ((d.quadEnableSeq & 0xf) << 16) |
      ((d.cmdPadsAfterInit & 0xf) << 20) |
      ((d.cmdPadsAfterPor & 0xf) << 24) |
      ((d.probeType & 0xf) << 28)) >>>
    0;
  const opt1 =
    ((d.driveStrength & 0xff) |
      ((d.connectionSel & 0xf) << 8) |
      ((d.pinGroupSel & 0xf) << 12) |
      ((d.ioVoltage & 0xf) << 16) |
      ((d.option1Reserved & 0xfff) << 20)) >>>
    0;
  return { header, opt0, opt1 };
}

export function isXpiHeaderValid(d: DecodedXpiOptions): boolean {
  return d.tag === XPI_NOR_OPTION_TAG && d.headerReserved === 0 && (d.words === 1 || d.words === 2);
}

export function isXpiOption1Active(d: DecodedXpiOptions): boolean {
  return d.words >= 2;
}

export function xpiFreqLabel(opt: number, en: boolean): string {
  switch (opt) {
    case 0:
      return en ? 'Default' : '默认';
    case 1:
      return en ? '30 MHz (Safe)' : '30 MHz（安全）';
    case 2:
      return '50 MHz';
    case 3:
      return '66 MHz';
    case 4:
      return '80 MHz';
    case 5:
      return '104 MHz';
    case 6:
      return '120 MHz';
    case 7:
      return '133 MHz';
    case 8:
      return '166 MHz';
    case 9:
      return '200 MHz';
    default:
      return `SoC #${opt}`;
  }
}

export function xpiProbeLabel(opt: number): string {
  switch (opt) {
    case 0:
      return 'SFDP SDR';
    case 1:
      return 'SFDP DDR';
    case 2:
      return 'Quad Read (0xEB)';
    case 3:
      return 'Dual Read (0xBB)';
    case 4:
      return 'HyperBus 1.8 V';
    case 5:
      return 'HyperBus 3.0 V';
    case 6:
      return 'OctaBus DDR';
    case 7:
      return 'OctaBus SDR';
    case 8:
      return 'Xccela DDR';
    case 9:
      return 'Xccela SDR';
    case 10:
      return 'EcoXiP DDR';
    case 11:
      return 'EcoXiP SDR';
    default:
      return `Mode #${opt}`;
  }
}

export function xpiQuadEnableLabel(opt: number, en: boolean): string {
  switch (opt) {
    case 0:
      return en ? 'Auto / Ignore' : '自动 / 忽略';
    case 1:
      return 'SR1 Bit 6';
    case 2:
      return 'SR2 Bit 1';
    case 3:
      return 'SR2 Bit 7';
    case 4:
      return 'SR2 Bit 1 (0x31)';
    default:
      return `QE #${opt}`;
  }
}

export function xpiPadsLabel(opt: number): string {
  switch (opt) {
    case 0:
      return '1-pad';
    case 1:
      return '2-pad';
    case 2:
      return '4-pad';
    case 3:
      return '8-pad';
    default:
      return `Pad #${opt}`;
  }
}

export function xpiMiscLabel(opt: number, en: boolean): string {
  switch (opt) {
    case 0:
      return en ? 'Default' : '默认';
    case 1:
      return en ? 'SPI only' : '仅 SPI';
    case 2:
      return en ? 'Internal loopback' : '内部回环';
    case 3:
      return en ? 'External DQS' : '外部 DQS';
    default:
      return `Misc #${opt}`;
  }
}

export function xpiConnectionLabel(opt: number): string {
  switch (opt) {
    case 0:
      return 'Port A · CS0';
    case 1:
      return 'Port B · CS0';
    case 2:
      return 'Port A+B · CS0';
    case 3:
      return 'Port A · CS0+CS1';
    case 4:
      return 'Port B · CS0+CS1';
    default:
      return `Conn #${opt}`;
  }
}

export function xpiPinGroupLabel(opt: number, en: boolean): string {
  switch (opt) {
    case 0:
      return en ? 'Group 1 (Primary)' : '第 1 组（主引脚）';
    case 1:
      return en ? 'Group 2 (Secondary)' : '第 2 组（备选引脚）';
    default:
      return en ? `Group #${opt + 1}` : `第 ${opt + 1} 组`;
  }
}

export function xpiIoVoltageLabel(opt: number): string {
  switch (opt) {
    case 0:
      return '3.0 V';
    case 1:
      return '1.8 V';
    default:
      return `IO #${opt}`;
  }
}

export function formatXpiSummary(header: number, opt0: number, opt1: number, en: boolean): string {
  const d = decodeXpiOptions(header, opt0, opt1);
  const parts = [xpiFreqLabel(d.freqOpt, en), xpiProbeLabel(d.probeType)];
  if (isXpiOption1Active(d)) {
    parts.push(xpiConnectionLabel(d.connectionSel));
    parts.push(en ? `Group ${d.pinGroupSel + 1}` : `引脚组 ${d.pinGroupSel + 1}`);
    parts.push(xpiIoVoltageLabel(d.ioVoltage));
  } else {
    parts.push(en ? 'Default pinout (1 word)' : '默认引脚（1 字）');
  }
  return parts.join(' · ');
}
