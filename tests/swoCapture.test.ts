// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import test from 'node:test';
import { packetsFromSwoBytes, semihostingPacketsForHalt, SwoItmStreamDecoder } from '../src/engine/swoCapture';
import { encodeSwoItmText } from '../src/engine/swoItmDecoder';
import type { ParsedElfImage } from '../src/types/debugger';

test('SWO byte capture decodes ITM port text into console packets', () => {
  const encoded = encodeSwoItmText(0, 'hello');
  const packets = packetsFromSwoBytes(encoded, 7);
  assert.equal(packets.length, 1);
  assert.equal(packets[0]?.kind, 'itm');
  assert.equal(packets[0]?.port, 0);
  assert.equal(packets[0]?.text, 'hello');
  assert.equal(packets[0]?.timestampMs, 7);
});

test('ARM semihosting halt capture reads SYS_WRITE0 text from target memory', async () => {
  const elf = {
    header: { architecture: 'ARM_CORTEX_M' },
    instructions: [{ address: 0x1000, mnemonic: 'bkpt', operands: '0xab' }],
  } as unknown as ParsedElfImage;
  const memory = new TextEncoder().encode('console says hi\0');
  const packets = await semihostingPacketsForHalt(
    elf,
    { R0: 4, R1: 0x2000_0000 },
    0x1000,
    async () => memory,
  );
  assert.equal(packets.length, 1);
  assert.equal(packets[0]?.kind, 'semihost');
  assert.equal(packets[0]?.text, 'console says hi');
});


test('stateful SWO decoder preserves multi-byte and PC packets split across chunks', () => {
  // 2-byte ITM stimulus packet for port 0: header 0x02 + ASCII "hi".
  // DWT PC sample header 0x17 + little-endian 0x08001234.
  const stream = Uint8Array.of(0x02, 0x68, 0x69, 0x17, 0x34, 0x12, 0x00, 0x08);
  const decoder = new SwoItmStreamDecoder();
  const collected = [];
  for (const byte of stream) collected.push(...decoder.push(Uint8Array.of(byte), 11));
  assert.equal(collected.length, 2);
  assert.equal(collected[0]?.text, 'hi');
  assert.equal(collected[0]?.port, 0);
  assert.equal(collected[1]?.text, 'PC=0x08001234');
});

test('UTF-8 carries across ITM chunks independently per port and resets', () => {
  const bytes = encodeSwoItmText(0, '中');
  const stream = new SwoItmStreamDecoder();
  assert.deepEqual(stream.push(bytes.slice(0, 2)), []);
  assert.equal(stream.push(encodeSwoItmText(1, '好'))[0]?.text, '好');
  assert.equal(stream.push(bytes.slice(2))[0]?.text, '中');
  stream.push(bytes.slice(0, 2));
  stream.reset();
  assert.equal(stream.push(encodeSwoItmText(0, 'A'))[0]?.text, 'A');
});
