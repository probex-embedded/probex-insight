// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  cleanSvdDescription,
  formatFieldAccessBadge,
  parseCmsisSvdXml,
  parseDescriptionEnums,
} from '../src/engine/svdParser';

test('cleanSvdDescription preserves full multi-line comments and strips XML indentation', () => {
  const raw = `
    Transfer count for write data
      0x0: 1 byte
      0x1: 2 bytes
      0x2: 3 bytes
      0x3: 4 bytes

    Long explanation exceeding 120 characters: ${'A'.repeat(220)}
  `;
  const cleaned = cleanSvdDescription(raw);
  assert.ok(cleaned.length > 260, 'must not truncate descriptions at 120 chars');
  assert.ok(cleaned.includes('\n  0x0: 1 byte\n  0x1: 2 bytes'), 'relative indentation is preserved');
  assert.ok(!cleaned.startsWith(' '), 'common XML indentation is stripped');
});

test('parseDescriptionEnums extracts structured option tables and ignores per-bit bus masks', () => {
  const modeDesc = `resource work mode
0:auto turn on and off as system required(recommended)
1:always on
2:always off
3:reserved`;
  const modeEnums = parseDescriptionEnums(modeDesc, 2);
  assert.deepEqual(
    modeEnums?.map((e) => [e.value, e.name, e.inferred]),
    [
      [0, 'auto turn on and off as system required(recommended)', true],
      [1, 'always on', true],
      [2, 'always off', true],
      [3, 'reserved', true],
    ],
  );

  const dashDesc = `UART TX Idle Detect Enable
0 - Disable
1 - Enable`;
  assert.deepEqual(
    parseDescriptionEnums(dashDesc, 1)?.map((e) => [e.value, e.name]),
    [
      [0, 'Disable'],
      [1, 'Enable'],
    ],
  );

  const hexDesc = `Address length in bytes
0x0: 1 byte
0x1: 2 bytes
0x2: 3 bytes
0x3: 4 bytes`;
  assert.deepEqual(
    parseDescriptionEnums(hexDesc, 2)?.map((e) => [e.value, e.name]),
    [
      [0, '1 byte'],
      [1, '2 bytes'],
      [2, '3 bytes'],
      [3, '4 bytes'],
    ],
  );

  // Per-bit bus mask across 32 bits must NOT be misparsed as an enum table
  const busMaskDesc = `GPIO input bus value, each bit represents a bus bit
0: low level presents on chip pin
1: high level presents on chip pin`;
  assert.equal(parseDescriptionEnums(busMaskDesc, 32), undefined);
});

test('parseCmsisSvdXml supports forward derivedFrom, field dim arrays, enum derivedFrom, W1C, and interrupts', () => {
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<device>
  <name>TEST_MCU</name>
  <description>Test Device</description>
  <peripherals>
    <peripheral derivedFrom="UART0">
      <name>UART1</name>
      <baseAddress>0xF0044000</baseAddress>
      <interrupt>
        <name>IRQ_UART1</name>
        <value>28</value>
        <description>UART1 global interrupt</description>
      </interrupt>
    </peripheral>
    <peripheral>
      <name>UART0</name>
      <groupName>UART</groupName>
      <description>Universal Asynchronous Receiver/Transmitter</description>
      <baseAddress>0xF0040000</baseAddress>
      <interrupt>
        <name>IRQ_UART0</name>
        <value>27</value>
      </interrupt>
      <registers>
        <register>
          <name>CTRL</name>
          <description>Control Register
Line 2 of register documentation</description>
          <addressOffset>0x00</addressOffset>
          <size>32</size>
          <resetValue>0x00000001</resetValue>
          <resetMask>0xFFFFFFFF</resetMask>
          <fields>
            <field>
              <name>EN</name>
              <description>Enable peripheral</description>
              <bitOffset>0</bitOffset>
              <bitWidth>1</bitWidth>
              <enumeratedValues>
                <name>EnableEnum</name>
                <enumeratedValue><name>OFF</name><value>0</value></enumeratedValue>
                <enumeratedValue><name>ON</name><value>1</value></enumeratedValue>
              </enumeratedValues>
            </field>
            <field>
              <name>TX_EN</name>
              <bitOffset>1</bitOffset>
              <bitWidth>1</bitWidth>
              <enumeratedValues derivedFrom="EnableEnum" />
            </field>
            <field>
              <name>CH%s_MODE</name>
              <description>Channel mode
0: Idle
1: Active
2: DMA
3: Fault</description>
              <dim>2</dim>
              <dimIncrement>2</dimIncrement>
              <dimIndex>A-B</dimIndex>
              <bitOffset>4</bitOffset>
              <bitWidth>2</bitWidth>
            </field>
            <field>
              <name>IRQ_CLR</name>
              <bitRange>[16:16]</bitRange>
              <modifiedWriteValues>oneToClear</modifiedWriteValues>
            </field>
          </fields>
        </register>
        <register>
          <name>RBR</name>
          <addressOffset>0x20</addressOffset>
          <alternateGroup>UNION_20</alternateGroup>
          <access>read-only</access>
          <readAction>clear</readAction>
          <description>Receive Buffer Register</description>
        </register>
      </registers>
    </peripheral>
  </peripherals>
</device>`;

  const parsed = parseCmsisSvdXml(xml);
  assert.equal(parsed.deviceName, 'TEST_MCU');
  assert.equal(parsed.peripherals.length, 2);

  // Forward derivedFrom resolved cleanly and kept its own IRQ & groupName
  const uart1 = parsed.peripherals.find((p) => p.name === 'UART1')!;
  assert.equal(uart1.groupName, 'UART');
  assert.equal(uart1.baseAddress, 0xf0044000);
  assert.equal(uart1.interrupts?.[0]?.name, 'IRQ_UART1');
  assert.equal(uart1.interrupts?.[0]?.value, 28);
  assert.equal(uart1.registers[0]?.address, 0xf0044000);

  const uart0 = parsed.peripherals.find((p) => p.name === 'UART0')!;
  const ctrl = uart0.registers.find((r) => r.name === 'CTRL')!;
  assert.equal(ctrl.resetValue, 1);
  assert.equal(ctrl.resetMask, 0xffffffff);
  assert.ok(ctrl.description.includes('\nLine 2 of register documentation'));

  // Derived enum + dim field expansion + W1C metadata
  const txEn = ctrl.fields?.find((f) => f.name === 'TX_EN');
  assert.deepEqual(txEn?.enumeratedValues?.map((e) => e.name), ['OFF', 'ON']);

  const chA = ctrl.fields?.find((f) => f.name === 'CHA_MODE');
  const chB = ctrl.fields?.find((f) => f.name === 'CHB_MODE');
  assert.equal(chA?.bits, '5:4');
  assert.equal(chB?.bits, '7:6');
  assert.equal(chB?.enumeratedValues?.length, 4);

  const clr = ctrl.fields?.find((f) => f.name === 'IRQ_CLR');
  assert.equal(formatFieldAccessBadge(clr?.access, clr?.modifiedWriteValues, clr?.readAction), 'W1C');

  const rbr = uart0.registers.find((r) => r.name === 'RBR')!;
  assert.equal(rbr.alternateGroup, 'UNION_20');
  assert.equal(rbr.readAction, true);
  assert.equal(formatFieldAccessBadge(rbr.access, rbr.modifiedWriteValues, rbr.readActionType), 'RC');
});

test('parseCmsisSvdXml parses real HPM5151_svd.xml with full comments and decoded options', (t) => {
  const svdPath = '/home/builder/repos/hpm_sdk/soc/HPM5100/HPM5151/HPM5151_svd.xml';
  if (!fs.existsSync(svdPath)) {
    t.skip('HPM5151_svd.xml not present on this host');
    return;
  }
  const parsed = parseCmsisSvdXml(fs.readFileSync(svdPath, 'utf8'));
  assert.equal(parsed.deviceName, 'HPM5151');
  assert.equal(parsed.peripherals.length, 63);
  const uart0 = parsed.peripherals.find((p) => p.name === 'UART0')!;
  assert.equal(uart0.groupName, 'UART');
  const txIdleEn = uart0.registers
    .find((r) => r.name === 'IDLE_CFG')
    ?.fields?.find((f) => f.name === 'TX_IDLE_EN');
  assert.ok(txIdleEn);
  assert.deepEqual(txIdleEn.enumeratedValues?.map((e) => [e.value, e.name]), [
    [0, 'Disable'],
    [1, 'Enable'],
  ]);
  const spi0 = parsed.peripherals.find((p) => p.name === 'SPI0')!;
  const wrCnt = spi0.registers
    .find((r) => r.name === 'WR_TRANS_CNT' || r.name === 'wr_trans_cnt')
    ?.fields?.find((f) => f.name === 'WRTRANCNT');
  assert.ok((wrCnt?.description?.length ?? 0) > 200, 'full multi-line SPI comment must be preserved');
});

test('SVD register expansion follows declared dimensions and rejects address overflow', () => {
  const array = (count: number, stride: number) => parseCmsisSvdXml(`
    <device><name>Device</name><peripherals><peripheral><name>P</name><baseAddress>0</baseAddress>
    <registers><register><name>R%s</name><addressOffset>0</addressOffset><dim>${count}</dim>
    <dimIndex>0-${count - 1}</dimIndex><dimIncrement>${stride}</dimIncrement></register></registers>
    </peripheral></peripherals></device>`);
  const registers = array(100001, 4).peripherals[0]!.registers;
  assert.equal(registers.length, 100001);
  assert.equal(registers.at(-1)?.address, 400000);
  assert.throws(() => array(3, 0x80000000), /SVD/);
});
