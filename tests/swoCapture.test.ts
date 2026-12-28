// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import test from 'node:test';
import { ProbeXSessionClient, ProbeXTauriUsbTransport, type ProbeXDiscoveredSession } from '../src/engine/probexClient';
import { decodeProbeXFrame, encodeProbeXFrame, ProbeXDebugTransportKind, ProbeXFlags } from '../src/engine/probexProtocol';
import { captureNativeSwo, resolveSwoMemory } from '../src/engine/nativeSwo';
import { nativeSwoProfile } from '../src/engine/swoTarget';
import { BUILTIN_CORTEX, registerImportedCortexTarget } from '../src/engine/cortexPackRegistry';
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

const profile = (name: string, ap: number, pack = BUILTIN_CORTEX, dfp = false, swoClockInput?: string) => registerImportedCortexTarget(pack, {
  vendor: 'NXP', family: 'MCX N', name, swoClockInput, core: dfp ? 'Cortex-M4' : 'Cortex-M33', hasSwoSequence: dfp || (name === 'MCXN947VDF' && ap === 0), processor: dfp ? 'cm4' : 'cm33_core0', ap, jtagDebug: true,
  coreProfile: {
    name: 'Cortex-M33', architecture: 'armv8-m.main', trustZone: 'optional', fpu: 'no',
    dsp: 'no', helium: 'no', cache: 'no', dataWatchpoints: 'full', cpuidPart: 0xd21,
  },
  ramRegions: [{ start: 0x04010000, size: 0x6000 }],
  banks: [{ name: 'Main', start: 0, size: 2097152, default: true }],
  hasScript: true, hasDfpFlash: true,
}, 'disabled').id;

test('MCXN947 automatic setup is limited to built-in core 0 AP0 profiles', () => {
  assert.ok(nativeSwoProfile(profile('MCXN947VDF', 0)));
  assert.ok(!nativeSwoProfile(profile('MCXN947VDF', 1)));
  assert.ok(!nativeSwoProfile(profile('MCXN947VDF', 0, 'a'.repeat(64))));
  assert.ok(!nativeSwoProfile(profile('MCXN547VDF', 0)));
  assert.ok(!nativeSwoProfile('psoc6'));
});

test('passive SWO memory selection follows the active AP and its declared RAM', () => {
  const chip = profile('MCXN547VDF', 2);
  const window = { address: 0x04010004, words: 17 };
  assert.equal(resolveSwoMemory(chip, 2, window)?.ap, 2);
  assert.throws(() => resolveSwoMemory(chip, 0, window), /RAM/);
  assert.throws(() => resolveSwoMemory(chip, 2, { ...window, address: 1 }), /RAM/);
  assert.equal(nativeSwoProfile(chip), undefined);
});

const mcxRoute = {
  fields: [{ ap: 0, width: 32, address: 0x50000268, mask: 7, value: 0 }], apv2: false,
  checks: [[0xe000efb8, 0x30, 0x30, 0x30], [0x50000ffc, 0xfffff00, 0x520900, 0x520900], [0x50000268, 7, 3, 7],
    [0x50000308, 0x40000000, 0x40000000, 0x40000000]] as [number, number, number, number][],
};
test('MCXN947 preview never reads gated TPIU and rejects incompatible clocks and ranges', async () => {
  const p = nativeSwoProfile(profile('MCXN947VDF', 0))!;
  const previewMcx = (...args: [number, number, {max_baud: number}, (a: number) => Promise<number>]) =>
    p.preview(...args, async () => mcxRoute);
  const registers = new Map([[0xe000ed00, 0x410fd214], [0xe000efb8, 0xf0], [0x50000ffc, 0x5209a0],
    [0x50000268, 7], [0x50000308, 0x40000000]]);
  const read = async (a: number) => { assert.ok(registers.has(a)); return registers.get(a)!; };
  const caps = { max_baud: 9_600_000 };
  for (const baud of [8_000_000, 9_600_000]) {
    const result = await previewMcx(baud, 48_000_000, caps, read);
    assert.equal(result.plan.baud.divisor, 48_000_000 / baud);
    await assert.rejects(previewMcx(baud, 150_000_000, caps, read), /divisor/);
    assert.throws(() => resolveSwoMemory(profile('MCXN947VDF', 0), 0, { address: 0x04015ffc, words: 2 }), /RAM/);
  }
  registers.set(0x50000268, 0);
  await assert.rejects(previewMcx(8_000_000, 48_000_000, caps, read), /precondition/);
});

test('Generic SWO IPC preserves the tail, uses actual byte counts and stops on sink failure', async () => {
  for (const fail of [false, true]) {
    let polls = 0;
    const usb = { async sessionCommand<T>(name: string, args: Record<string, unknown>): Promise<T> {
      if (name === 'swo_stream_start') return undefined as T;
      assert.equal(name, 'swo_stream_poll');
      assert.equal(args.stop, polls > 0 && fail);
      const bytes = new Uint8Array(21 + (polls ? 6 : 1048576));
      const header = new DataView(bytes.buffer);
      header.setUint8(0, polls++);
      header.setBigUint64(1, 1500000n, true);
      header.setBigUint64(13, 1000000n, true);
      if (polls === 2) header.setUint32(9, 4, true);
      bytes.fill(polls, 21);
      return bytes.buffer as T;
    } };
    const operation = captureNativeSwo(usb, 9_600_000, { kind: 'passive' }, 25_000_000,
      resolveSwoMemory('stm32f103zet6', 0, { address: 0x20000000, words: 2042 }), 10, () => false, () => { if (fail) throw Error('disk full'); });
    if (fail) await assert.rejects(operation, /disk full/);
    else {
      const result = await operation;
      assert.equal(result.swd?.mbps, 1.5);
      assert.deepEqual(result.swd?.snapshot, Uint8Array.of(2, 2, 2, 2));
      assert.equal(result.total, 1048578);
      assert.equal(result.data.length, 1048576);
      assert.deepEqual([...result.data.slice(-3)], [1, 2, 2]);
    }
    assert.equal(polls, 2);
  }
});

test('desktop SWO session consumes MCXN947 approval once and forwards the approved window', async () => {
  const chip = profile('MCXN947VDF', 0);
  for (const baud of [8_000_000, 9_600_000]) {
    const usb = new ProbeXTauriUsbTransport();
    const commands: string[] = [];
    class Client extends ProbeXSessionClient {
      attach() {
        this.session = { streaming: false, link: 'tauri-usb', activeTransport: {
          kind: ProbeXDebugTransportKind.ArmSwd, clockHz: 25_000_000, arch: 'ARM_CORTEX_M', idcodeOrDpidr: 1,
        } } as ProbeXDiscoveredSession;
      }
      protected override async armWord(a: number) {
        const word = new Map([[0xe000ed00, 0x410fd214], [0xe000efb8, 0xf0], [0x50000ffc, 0x5209a0],
          [0x50000268, 7], [0x50000308, 0x40000000]]).get(a);
        assert.notEqual(word, undefined);
        return word!;
      }
      caps(bytes: Uint8Array) {
        const req = decodeProbeXFrame(bytes)!;
        assert.equal(req.opcode, 0x11);
        assert.equal(req.payload[0], 0);
        const payload = new Uint8Array(24);
        payload[0] = 1;
        const view = new DataView(payload.buffer);
        view.setUint32(8, 9_600_000, true);
        view.setUint32(20, 32768, true);
        this.handleIncomingBytes(encodeProbeXFrame({ ...req, flags: ProbeXFlags.RESP, aux: 0, payload }));
      }
    }
    const client = new Client(usb, {
      targetChipId: () => chip, onSessionUpdate() {}, onWireLog() {}, onDisconnected() {}, onMetricsDelta() {}, onPeriodicBatch() {},
    });
    Object.assign(usb, { sessionId: 7, openFlag: true, sendFrame: async (b: Uint8Array) => client.caps(b),
      internals: { async invoke(name: string, args: Record<string, unknown>) {
        if (name === 'swo_dfp_preview') return mcxRoute;
        commands.push(name);
        assert.equal(args.sessionId, 7);
        if (name === 'swo_stream_start') {
          if (commands.length === 3) {
            assert.deepEqual(args.config, { baud, source: { kind: 'passive' }, hz: 25_000_000, ms: 20,
              memory: { vendor: 'NXP', device: 'MCXN947VDF', ap: 0, address: 0x04010080, words: 4 } });
            return;
          }
          assert.deepEqual(args.config, { baud, source: { dfp: { vendor: 'NXP', device: 'MCXN947VDF', processor: 'cm33_core0', ap: 0, clock: 48_000_000 } }, hz: 25_000_000, ms: 20,
            memory: { vendor: 'NXP', device: 'MCXN947VDF', ap: 0, address: 0x04012000, words: 2042 } });
          return;
        }
        return Uint8Array.of(1, ...new Array(20).fill(0), 1, 65).buffer;
      } },
    });
    client.attach();
    const signal = new AbortController().signal;
    const memory = { address: 0x04012000, words: 2042 };
    const approval = await client.previewSwoTarget(baud, 48_000_000, signal, memory);
    memory.address = 0;
    const result = await client.recordSwo(baud, 20, signal, undefined, approval);
    assert.deepEqual(commands, ['swo_stream_start', 'swo_stream_poll']);
    assert.deepEqual(result.data, Uint8Array.of(1, 65));
    assert.equal(client.getSession()?.streaming, false);
    await assert.rejects(client.recordSwo(baud, 20, signal, undefined, approval), /expired/);
    const passive = await client.recordSwo(baud, 20, signal, undefined, undefined, { address: 0x04010080, words: 4 });
    assert.equal(passive.targetRestored, undefined);
    assert.deepEqual(commands.slice(2), ['swo_stream_start', 'swo_stream_poll']);
  }
});

test('DFP preview binds the same built-in processor, AP and clock as capture', async () => {
  const p = nativeSwoProfile(profile('Model4', 2, BUILTIN_CORTEX, true))!;
  const caps = { max_baud: 9_600_000 };
  const fields = [{ ap: 2, width: 32, address: 0x40000000, mask: 7, value: 1 }];
  const read = async () => 0x410fc241;
  const result = await p.preview(9_600_000, 48_000_000, caps, read, async dfp => {
    assert.equal(dfp.ap, 2);
    assert.equal(dfp.processor, 'cm4');
    assert.deepEqual(p.source(48_000_000), { dfp });
    return { fields, checks: [], apv2: false };
  });
  assert.deepEqual(result.route, fields);
  await assert.rejects(p.preview(8_000_000, 48_000_000, caps, async () => 0, async () => ({ fields, checks: [], apv2: false })), /core/);
  await assert.rejects(p.preview(9_600_000, 50_000_000, caps, read, async () => ({ fields, checks: [], apv2: false })), /divisor/);
  assert.ok(!nativeSwoProfile(profile('Model4', 2, 'a'.repeat(64), true)));
});

test('SWO preview binds source clock and validates both divider stages', async () => {
  const p = nativeSwoProfile(profile('ClockModel', 0, BUILTIN_CORTEX, true, 'PERI_PCLK GR0'))!;
  assert.equal(p.clockLabel, 'PERI_PCLK GR0');
  const caps = { max_baud: 9_600_000 };
  const read = async () => 0x410fc241;
  const route = async () => ({ ...mcxRoute, checks: [], clockInput: ['PERI_PCLK GR0', 6] as [string, number] });
  const display = await p.preview(8_000_000, 48_000_000, caps, read, route);
  assert.equal(display.plan.baud.divisor, 6);
  assert.deepEqual(display.clockInput, ['PERI_PCLK GR0', 6]);
  await assert.rejects(p.preview(9_600_000, 48_000_000, caps, read, route), /prescaler/);
  await assert.rejects(p.preview(8_000_000, 48_000_000, caps, read, async () => mcxRoute), /clock input changed/);
});
