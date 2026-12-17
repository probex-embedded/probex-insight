// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decodeXpiOptions,
  encodeXpiOptions,
  formatXpiSummary,
  isXpiHeaderValid,
  isXpiOption1Active,
  xpiConnectionLabel,
  xpiFreqLabel,
  xpiIoVoltageLabel,
  xpiPinGroupLabel,
  xpiProbeLabel,
} from '../src/engine/hpmXpiOptions';

test('decodes and re-encodes official HPMicro board XPI option words losslessly', () => {
  // hpm5100evk / hpm5300evk: 2 words, 104 MHz SFDP SDR, Port A CS0, Pin Group 2, 3.0 V
  const evk = decodeXpiOptions(0xfcf90002, 0x00000005, 0x00001000);
  assert.equal(isXpiHeaderValid(evk), true);
  assert.equal(isXpiOption1Active(evk), true);
  assert.equal(evk.freqOpt, 5);
  assert.equal(evk.probeType, 0);
  assert.equal(evk.connectionSel, 0);
  assert.equal(evk.pinGroupSel, 1);
  assert.equal(evk.ioVoltage, 0);
  assert.deepEqual(encodeXpiOptions(evk), {
    header: 0xfcf90002,
    opt0: 0x00000005,
    opt1: 0x00001000,
  });

  // hpm6750rd: 2 words, 133 MHz SFDP SDR, Port B CS0, Pin Group 1
  const rd = decodeXpiOptions(0xfcf90002, 0x00000007, 0x00000100);
  assert.equal(isXpiHeaderValid(rd), true);
  assert.equal(rd.freqOpt, 7);
  assert.equal(rd.connectionSel, 1);
  assert.equal(rd.pinGroupSel, 0);
  assert.deepEqual(encodeXpiOptions(rd), {
    header: 0xfcf90002,
    opt0: 0x00000007,
    opt1: 0x00000100,
  });

  // hpm6750evk: 1 word, 133 MHz SFDP SDR, Option 1 inactive
  const hpm6750 = decodeXpiOptions(0xfcf90001, 0x00000007, 0x00000000);
  assert.equal(isXpiHeaderValid(hpm6750), true);
  assert.equal(isXpiOption1Active(hpm6750), false);
  assert.deepEqual(encodeXpiOptions(hpm6750), {
    header: 0xfcf90001,
    opt0: 0x00000007,
    opt1: 0x00000000,
  });

  assert.equal(isXpiHeaderValid(decodeXpiOptions(0x12340001, 0, 0)), false);
  assert.equal(isXpiHeaderValid(decodeXpiOptions(0xfcf90003, 0, 0)), false);
});

test('roundtrips every XPI bitfield and formats readable summaries', () => {
  const opts = decodeXpiOptions(0xfcf90002, 0, 0);
  opts.freqOpt = 8;
  opts.misc = 3;
  opts.dummyCycles = 10;
  opts.quadEnableSeq = 4;
  opts.cmdPadsAfterInit = 2;
  opts.cmdPadsAfterPor = 1;
  opts.probeType = 6;
  opts.driveStrength = 42;
  opts.connectionSel = 2;
  opts.pinGroupSel = 1;
  opts.ioVoltage = 1;

  const { header, opt0, opt1 } = encodeXpiOptions(opts);
  assert.deepEqual(decodeXpiOptions(header, opt0, opt1), opts);

  assert.equal(xpiFreqLabel(5, false), '104 MHz');
  assert.equal(xpiProbeLabel(0), 'SFDP SDR');
  assert.equal(xpiConnectionLabel(1), 'Port B · CS0');
  assert.equal(xpiPinGroupLabel(1, true), 'Group 2 (Secondary)');
  assert.equal(xpiIoVoltageLabel(1), '1.8 V');

  const zh = formatXpiSummary(0xfcf90002, 0x5, 0x1000, false);
  assert.equal(zh, '104 MHz · SFDP SDR · Port A · CS0 · 引脚组 2 · 3.0 V');

  const en1w = formatXpiSummary(0xfcf90001, 0x7, 0x0, true);
  assert.equal(en1w, '133 MHz · SFDP SDR · Default pinout (1 word)');
});
