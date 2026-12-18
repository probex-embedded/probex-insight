// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import test from 'node:test';
import { packetsFromSwoBytes, semihostingPacketsForHalt } from '../src/engine/swoCapture';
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
