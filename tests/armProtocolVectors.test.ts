// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import test from 'node:test';
import { armScopeSource } from '../src/engine/session/capture';
import { readFileSync } from 'node:fs';
import { BUILTIN_CORTEX, registerImportedCortexTarget } from '../src/engine/cortexPackRegistry';
import { ProbeXSessionClient, ProbeXTauriUsbTransport } from '../src/engine/probexClient';
import type { IProbeXFrameTransport, ProbeXDiscoveredSession, ProbeXPeriodicSampleBatch } from '../src/engine/probeTypes';
import {
  decodeProbeXFrame, encodeProbeXFrame, ProbeXArmOp, ProbeXControlOp, ProbeXDebugTransportKind as Link,
  ProbeXFlags, ProbeXStatus, ProbeXTunnel, ProbeXVoltagePreset, type ProbeXFrame,
} from '../src/engine/protocol/frame';
import {
  buildArmCoreRegBatchPayload,
  parseArmNativeDebugResponse,
  parseArmCoreRegBatchResponse,
  buildArmMemReadPayload,
  buildArmMemWritePayload,
} from '../src/engine/protocol/arm';

const vectors = JSON.parse(
  readFileSync(new URL('./fixtures/arm-protocol-vectors.json', import.meta.url), 'utf8'),
);
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');

test('ARM protocol payloads match the shared firmware vectors', () => {
  const read = vectors.memRead;
  assert.equal(
    hex(buildArmMemReadPayload(read.clockHz, read.address, read.words, read.ap)),
    read.hex,
  );
  const write = vectors.memWrite;
  assert.equal(
    hex(buildArmMemWritePayload(write.clockHz, write.address, Uint8Array.from(write.data), write.ap)),
    write.hex,
  );
  const core = vectors.coreRegRead;
  assert.equal(
    hex(buildArmCoreRegBatchPayload(core.clockHz, [{ kind: 0, selector: core.selector }], core.ap)),
    core.hex,
  );
});

test('Cortex-M batches and debug receipts reject incomplete or unsuccessful operations', () => {
  assert.throws(() => buildArmCoreRegBatchPayload(1_000_000, Array(33).fill({ kind: 0, selector: 0 })));
  assert.throws(() => buildArmCoreRegBatchPayload(1_000_000, Array(17).fill({ kind: 1, selector: 0 })));
  assert.equal(buildArmCoreRegBatchPayload(10_000_000, Array(32).fill({ kind: 0, selector: 0 }))[5], 32);
  assert.throws(() => parseArmCoreRegBatchResponse(Uint8Array.of(2, 0, 1, 2, 3, 4)));
  const reply = new Uint8Array(32);
  reply[0] = 3;
  assert.throws(() => parseArmNativeDebugResponse(reply, 2));
  reply[2] = 1;
  assert.throws(() => parseArmNativeDebugResponse(reply, 3));
});

function mockCortexSession(kind = Link.ArmSwd, swdTargetSel?: number, builtin = false,
  linkKind: 'webusb' | 'tauri-usb' = 'webusb', name = 'STUB_DUAL') {
  const target = registerImportedCortexTarget(builtin ? BUILTIN_CORTEX : 'a'.repeat(64), {
    vendor: 'Example', family: 'Dual', name, core: 'Cortex-M7', processor: 'CM7', ap: 0,
    coreProfile: {
      name: 'Cortex-M7', architecture: 'armv7-m', trustZone: 'no', fpu: 'yes',
      dsp: 'yes', helium: 'no', cache: 'yes', dataWatchpoints: 'full', cpuidPart: 0xc27,
    },
    jtagDebug: true, jtagBypassIrBits: 5, banks: builtin ? [{ name: 'Main', start: 0, size: 4096, default: true, jtagBypassIrBits: 18 }] : [], hasScript: false, hasDfpFlash: false,
  }, builtin ? 'disabled' : undefined, { swdTargetSel }, [[0, 'CM7'], [3, 'CM4']]);
  const sent: ProbeXFrame[] = [];
  const streamDepth: boolean[] = [];
  const batches: ProbeXPeriodicSampleBatch[] = [];
  const errors: string[] = [];
  const transport: IProbeXFrameTransport = {
    label: 'Mock ProbeX', linkKind, isOpen: () => true,
    async open() {}, async close() {},
    async sendFrame(bytes) { sent.push(decodeProbeXFrame(bytes)!); },
    setStreaming(value) { streamDepth.push(value); },
  };
  class TestSession extends ProbeXSessionClient {
    setDetached() {
      this.session = { ...this.session!, activeTransport: null, transports: [
        { kind, available: true, supportedFrequenciesHz: [1_000_000, 10_000_000] },
      ] } as ProbeXDiscoveredSession;
    }
    setAttachedArm() {
      this.session = {
        activeTransport: { kind, arch: 'ARM_CORTEX_M', clockHz: 1_000_000 },
        streaming: false, streamSamplesRx: 0,
      } as ProbeXDiscoveredSession;
    }
    receive(frame: ProbeXFrame) { this.handleIncomingBytes(encodeProbeXFrame(frame)); }
  }
  const client = new TestSession(transport, {
    targetChipId: () => target.id, onSessionUpdate() {}, onWireLog() {},
    onMetricsDelta() {}, onDisconnected() {},
    onSamplingError: error => errors.push(error),
    onPeriodicBatch: batch => batches.push(batch),
  });
  client.setAttachedArm();
  const reply = (frame: ProbeXFrame, payload = new Uint8Array(), flags = ProbeXFlags.RESP) =>
    client.receive({ ...frame, payload, flags });
  return { client, sent, streamDepth, batches, errors, reply, target };
}

test('APv2 forwards the full component address once and never retries on APSEL', async () => {
  const { client, sent } = mockCortexSession(Link.ArmSwd);
  await assert.rejects(client.armApv2(0x100009000, 'step'), /desktop/);
  let calls = 0;
  Object.assign(client, { desktopCortexDebug: async (action: string, args: unknown) => {
    calls++;
    assert.equal(action, 'apv2');
    assert.deepEqual(args, { apv2Base: 0x100009000, apv2Action: 'step_registers' });
    throw Error('lost response');
  } });
  await assert.rejects(client.armApv2(1, 'resume'), /Invalid/);
  await assert.rejects(client.armApv2(2 ** 52, 'resume'), /Invalid/);
  await assert.rejects(client.armApv2(0x100009000, 'step_registers'), /lost response/);
  assert.equal(calls, 1);
  assert.equal(sent.length, 0);
});

test('Cortex-M WebUSB AP changes follow the firmware wire format and require a valid ACK', async () => {
  for (const kind of [Link.ArmSwd, Link.ArmJtag]) {
    const { client, sent, reply } = mockCortexSession(kind);
    const selecting = client.selectTargetCore(3);
    await new Promise(resolve => setTimeout(resolve, 0)); // wait for debug point cleanup
    const request = sent[0]!;
    assert.equal(request.tunnelId, ProbeXTunnel.ArmCoreSight);
    assert.equal(request.opcode, ProbeXArmOp.TRANSFER_SWD);
    // probex-firmware: u32 clock, DP write flags for SELECT, 3 reserved zeroes, APSEL << 24.
    assert.equal(hex(request.payload), '40420f000800000000000003');
    assert.equal(client.getActiveCoreIndex(), 0);
    reply(request, Uint8Array.of(1, 0, 0, 0));
    await selecting;
    assert.equal(client.getActiveCoreIndex(), 3);
    const rejected = assert.rejects(client.selectTargetCore(0), /not acknowledged/);
    await new Promise(resolve => setTimeout(resolve, 0));
    reply(sent[1]!, Uint8Array.of(0, 0, 0, 0));
    await rejected;
    assert.equal(client.getActiveCoreIndex(), 3);
  }
});

test('Cortex-M Scope pins AP3 and ignores stale data, errors and final frames across restart', async () => {
  const { client, sent, streamDepth, batches, errors, reply } = mockCortexSession();
  const regions = [{ addr: 0x20000000, bytes: 4 }];
  const select = client.selectTargetCore(3);
  await new Promise(resolve => setTimeout(resolve, 0));
  reply(sent[0]!, Uint8Array.of(1, 0, 0, 0));
  await select;
  await client.startPeriodicSampling(regions, 250);
  const old = sent[1]!;
  assert.equal(old.opcode, ProbeXArmOp.STRICT_DUMP);
  assert.equal(old.payload[4], 3);
  const stop = client.stopPeriodicSampling();
  await assert.rejects(client.startPeriodicSampling(regions, 250), /上一条周期采样/);
  const stopFrame = sent[2]!;
  assert.equal(stopFrame.payload.length, 0);
  client.receive({ ...old, payload: new Uint8Array(), flags: ProbeXFlags.STREAM_ERROR, aux: ProbeXStatus.CANCELLED });
  reply(stopFrame);
  await stop;
  assert.deepEqual(errors, []);

  await client.startPeriodicSampling(regions, 250);
  const current = sent[3]!;
  assert.notEqual(current.tag, old.tag);
  const payload = new Uint8Array(44);
  const data = new DataView(payload.buffer);
  data.setUint32(0, 1_000_000, true); // timer frequency
  data.setUint16(4, 4, true); // bytes per sample
  data.setUint16(8, 2, true); // sample count
  data.setBigUint64(20, 100n, true);
  data.setUint32(28, 0x33445566, true);
  data.setBigUint64(32, 200n, true);
  data.setUint32(40, 0x77889900, true);
  for (const flags of [ProbeXFlags.STREAM_MORE, ProbeXFlags.STREAM, ProbeXFlags.STREAM_ERROR, ProbeXFlags.RESP_ERROR]) {
    client.receive({ ...old, flags, aux: flags & ProbeXFlags.ERROR ? ProbeXStatus.BUSY : ProbeXStatus.OK, payload });
  }
  assert.equal(batches.length, 0);
  assert.deepEqual(errors, []);
  assert.equal(client.getActiveStreamTag(), current.tag);
  assert.equal(client.getSession()?.streaming, true);
  assert.equal(streamDepth.at(-1), true);

  client.receive({ ...current, flags: ProbeXFlags.STREAM_MORE, payload });
  assert.deepEqual(batches[0]?.records.map(r => r.timestampMs), [0.1, 0.2]);
  assert.deepEqual(batches[0]?.records.map(r => new DataView(r.data.buffer).getUint32(0, true)), [0x33445566, 0x77889900]);
  client.receive({ ...current, flags: ProbeXFlags.STREAM, payload: new Uint8Array(0) });
  assert.equal(client.getSession()?.streaming, false);
  assert.equal(client.getSession()?.streamSamplesRx, 2);
  assert.equal(client.getActiveStreamTag(), null);
  assert.equal(streamDepth.at(-1), false);

  await client.startPeriodicSampling(regions, 250);
  client.receive({ ...sent[4]!, flags: ProbeXFlags.RESP_ERROR, aux: ProbeXStatus.BUSY, payload: new Uint8Array(0) });
  assert.deepEqual(errors, ['BUSY']);
  assert.equal(client.getActiveStreamTag(), null);
  assert.equal(client.getSession()?.streaming, false);
  assert.equal(streamDepth.at(-1), false);
});

test('Cortex-M Scope discards ownership on peripheral and wire session resets', async () => {
  const { client, sent, streamDepth, errors, reply } = mockCortexSession();
  const regions = [{ addr: 0x20000000, bytes: 4 }];
  await client.startPeriodicSampling(regions, 250);
  const original = sent[0]!;
  const voltage = client.setVoltagePreset(ProbeXVoltagePreset.V3_3);
  assert.equal(sent[1]?.opcode, ProbeXControlOp.ELECTRICAL);
  reply(sent[1]!, Uint8Array.of(ProbeXVoltagePreset.V3_3, 1)); // Probe confirmed session reset.
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(sent[2]?.opcode, ProbeXControlOp.ELECTRICAL);
  reply(sent[2]!, new Uint8Array(6));
  await voltage;
  assert.equal(client.getActiveStreamTag(), null);
  assert.equal(client.getSession()?.streaming, false);
  assert.equal(client.getSession()?.activeTransport, null);
  assert.equal(streamDepth.at(-1), false);

  client.setAttachedArm(); // a newly verified attach on the same client
  await client.startPeriodicSampling(regions, 250);
  const restarted = sent[3]!;
  assert.notEqual(original.tag, restarted.tag);
  client.receive({ tunnelId: ProbeXTunnel.Control, flags: ProbeXFlags.RESP_ERROR,
    opcode: 0, tag: 0, aux: ProbeXStatus.LENGTH_MISMATCH, payload: new Uint8Array(0) });
  assert.equal(client.getActiveStreamTag(), null);
  assert.equal(client.getSession()?.activeTransport, null);
  assert.deepEqual(errors, ['ProbeX SESSION_FAULT (LENGTH_MISMATCH). Disconnect and reconnect.']);
  assert.equal(streamDepth.at(-1), false);
});
test('WebUSB restores owned breakpoints before DP SELECT', async () => {
  const { client, sent, reply } = mockCortexSession();
  const receipt = (action: number) => {
    const ok = new Uint8Array(32);
    ok[0] = action;
    ok.set(sent.at(-1)!.payload.slice(8, 12), 4);
    reply(sent.at(-1)!, ok);
  };
  Object.assign(client, { armWord: async () => 0x21 });
  const install = client.installBreakpoint(0x8000100, 12);
  await Promise.resolve();
  receipt(7);
  await install;
  const sw = client.selectTargetCore(3);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual([...sent[0]!.payload.slice(16)], [1, 0, 2, 0]);
  assert.equal(sent[0]!.payload[8], 1);
  assert.equal(sent[1]!.payload[0], 8);
  assert.equal(sent[1]!.payload[1], 0);
  assert.equal(sent[1]!.payload[8], 2);
  assert.equal(sent[1]!.payload[12], 1);
  receipt(8);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(sent[2]!.opcode, ProbeXArmOp.TRANSFER_SWD);
  reply(sent[2]!, Uint8Array.of(1, 0, 0, 0));
  await sw;
});

test('failed AP status sync rolls back AP or invalidates transport', async () => {
  const { client } = mockCortexSession();
  Object.assign(client, { desktopCortexDebug: async (action: string, args: { ap: number }) => {
    if (action === 'status' && args.ap === 3) throw Error('status failed');
    return {};
  }});
  await assert.rejects(client.selectTargetCore(3));
  if (client.getSession()?.activeTransport) assert.equal(client.getActiveCoreIndex(), 0);
});

test('unavailable watchpoint does not leave trace enabled', async () => {
  const { client } = mockCortexSession();
  const mem = new Map<number, number>();
  Object.assign(client, {
    armWord: async (a: number) => mem.get(a) ?? 0,
    armWriteWord: async (a: number, v: number) => mem.set(a, v),
  });
  await assert.rejects(client.installWatchpoint(0x20000000, 4, 'write'));
  assert.equal(mem.get(0xe000edfc) ?? 0, 0);
});

test('DWT preserves other DEMCR bits and shares TRCENA with other slots and SWO', async () => {
  for (const swo of [false, true]) {
    const { client } = mockCortexSession();
    const demcr = 0xe000edfc;
    const mem = new Map([[demcr, 2], [0xe0001000, 2 << 28]]);
    Object.assign(client, {
      armWord: async (a: number) => mem.get(a) ?? 0,
      armWriteWord: async (a: number, v: number) => mem.set(a, v),
    });
    await client.installWatchpoint(0x20000000, 4, 'write', 0);
    await client.installWatchpoint(0x20000004, 4, 'read', 1);
    await client.removeWatchpoint(0);
    assert.equal(mem.get(demcr), 0x1000002);
    if (swo) client['retainSwoTrace']();
    await client.removeWatchpoint(1);
    assert.equal(mem.get(demcr), swo ? 0x1000002 : 2);
  }
});

test('AP rollback failure blocks further operations until reconnect', async () => {
  const { client } = mockCortexSession();
  const calls: number[] = [];
  const debug = client['desktopCortexDebug'].bind(client);
  Object.assign(client, { desktopCortexDebug: async (action: string, args?: { ap: number }) => {
    if (action === 'select_ap') calls.push(args!.ap);
    if (action === 'status') throw Error('no status');
  }});
  await assert.rejects(client.selectTargetCore(3), /reconnect/);
  assert.deepEqual(calls, [3, 0]);
  assert.equal(client.getSession()?.reconnectRequired, true);
  assert.throws(() => debug('status'), /reconnect/);
});

test('WebUSB SNAPSHOT, HALT, RESUME and STEP follow firmware actions and one-shot tokens', async () => {
  const { client, sent, reply } = mockCortexSession();
  for (const [action, token, run] of [
    [1, 0, () => client.pollTargetHalted()],
    [2, 1, () => client.halt()],
    [4, 2, () => client.step()],
    [3, 3, () => client.resume()],
  ] as const) {
    const pending = run();
    const frame = sent.at(-1)!;
    assert.equal(frame.opcode, ProbeXArmOp.NATIVE_DEBUG);
    assert.equal(frame.payload[0], action);
    assert.equal(frame.payload[8], token);
    const result = new Uint8Array(32);
    result[0] = action;
    result[3] = action === 3 ? 4 : 12;
    result[4] = token;
    if (action !== 3) result[18] = 2;
    reply(frame, result);
    await pending;
  }
});

test('connect under reset releases the physical pin after a failed attach', async () => {
  const { client } = mockCortexSession();
  const operations: number[][] = [];
  Object.assign(client, {
    validateLink() {}, releaseTransport: async () => {},
    attachTransport: async () => { throw Error('attach failed'); },
    request: async (_: number, op: number, payload: Uint8Array) => {
      assert.equal(op, ProbeXArmOp.NRESET);
      operations.push([...payload]);
      return { payload: Uint8Array.of(Number(payload[0] === 1)) };
    },
  });
  client.getSession()!.transports = [];
  await assert.rejects(client.connectUnderReset(Link.ArmSwd, 1_000_000), /attach failed/);
  assert.deepEqual(operations, [[1], [2]]);
});

test('PSoC 6 WebUSB recovers a lost port without repeating SYSRESETREQ', async () => {
  for (const kind of [Link.ArmSwd, Link.ArmJtag]) {
    const { client } = mockCortexSession(kind, undefined, true, 'webusb', 'CY8C624ABZI-S2D44');
    const reset = 1 << 25;
    const reads: (number | Error)[] = [0, reset, 1 << 17];
    if (kind === Link.ArmJtag) reads.push(0, new Error('IoFault'), 0, reset, 1 << 17, 1 << 17, 1 << 17);
    reads.push(1 << 17);
    let demcr = 0;
    let requests = 0;
    let reconnects = 0;
    let enabled = false;
    let prematureReads = 0;
    Object.assign(client, {
      armWord: async (addr: number) => {
        if (addr === 0xe000edfc) return demcr;
        if (requests && !reconnects) prematureReads++;
        const next = reads.shift();
        if (next instanceof Error) throw next;
        return next;
      },
      armWriteWord: async (addr: number, data: number) => {
        if (addr === 0xe000edfc) demcr = data;
        if (addr === 0xe000edf0) enabled = data === 0xa05f0001;
        if (addr === 0xe000ed0c) {
          requests++;
          throw Error('IO_FAULT');
        }
      },
      reconnectPsoc6: async () => { reconnects++; },
      halt: async () => ({ pc: 0x101c0000 }),
    });
    assert.equal((await client.resetHalt()).pc, 0x101c0000);
    assert.equal(reconnects, kind === Link.ArmJtag ? 3 : 1);
    assert.ok(enabled);
    assert.equal(prematureReads, 0);
    assert.equal(requests, 1);
    assert.equal(demcr, 0);
    assert.equal(reads.length, 0);
  }
});

test('WebUSB reset checks SYSRESETREQ evidence and restores DEMCR without stepping', async () => {
  const { client } = mockCortexSession();
  const reset = 1 << 25;
  const halted = 1 << 17;
  const demcr = 0x1000002;
  let value = demcr;
  let requests = 0;
  let stops = 0;
  let reads: (number | Error)[] = [];
  let ignoreRestore = false;
  Object.assign(client, {
    armWord: async (addr: number) => {
      if (addr === 0xe000edfc) return value;
      assert.equal(addr, 0xe000edf0);
      const next = reads.shift();
      if (next instanceof Error) throw next;
      return next ?? 0;
    },
    armWriteWord: async (addr: number, data: number) => {
      if (addr === 0xe000edfc && !(ignoreRestore && data === demcr)) value = data;
      if (addr === 0xe000ed0c) {
        requests++;
        assert.equal(data, 0x05fa0004);
        throw Error('lost reset ACK');
      }
    },
    halt: async () => { stops++; return { pc: 0x8000020 }; },
  });
  reads = [reset, reset];
  await assert.rejects(client.resetHalt(), /already active/);
  assert.equal(requests, 0);
  assert.equal(stops, 0);
  assert.equal(value, demcr);
  reads = [reset, 0, new Error('temporary WAIT'), 0, reset, reset, 0, halted];
  assert.equal((await client.resetHalt()).pc, 0x8000020);
  assert.equal(requests, 1);
  assert.equal(stops, 1);
  assert.equal(reads.length, 0);
  assert.equal(value, demcr);
  for (const status of [0, reset | halted]) {
    reads = [0, reset, 0, status];
    await assert.rejects(client.resetHalt(), /halt unconfirmed/);
    assert.equal(value, demcr);
  }
  ignoreRestore = true;
  reads = [0, reset, 0, halted];
  await assert.rejects(client.resetHalt(), /restore failed/);
  const writes: number[] = [];
  Object.assign(client, {
    armWord: async () => { client.setAttachedArm(); return demcr; },
    armWriteWord: async (address: number) => { writes.push(address); },
  });
  await assert.rejects(client.resetHalt(), /session changed/);
  assert.deepEqual(writes, []);
});

test('ARM RTT rejects channel wrap, truncated reads and partial writes without retry', async () => {
  const { client, sent, reply } = mockCortexSession();
  const address = 0x20000100;
  await assert.rejects(client.writeRttDown(address, 'x', 16), /channel/);
  await assert.rejects(client.pollRttUp(address + 1), /control block/);
  await assert.rejects(client.writeRttDown(address, 'x'.repeat(8168)), /length/);
  assert.equal(sent.length, 0);
  const receipt = new Uint8Array(12);
  receipt[0] = 1;
  const read = client.pollRttUp(address, 15);
  assert.equal(sent[0]!.payload[11], 15);
  reply(sent[0]!, receipt);
  await assert.rejects(read, /read length/);
  const write = client.writeRttDown(address, '中', 15);
  assert.equal(sent[1]!.payload[11], 0x8f);
  reply(sent[1]!, receipt);
  await assert.rejects(write, /short write: 1\/4/);
  assert.equal(sent.length, 2);
  const full = client.writeRttDown(address, '中');
  receipt[0] = 4;
  reply(sent[2]!, receipt);
  await full;
});

test('RTT terminal preserves control bytes and UTF-8 split across reads', async () => {
  const { client, sent, reply } = mockCortexSession();
  const address = 0x20000100;
  const keys = ' a\x1b[A\r\x03\x04\x7f';
  const written = client.writeRttDown(address, keys, 1, true);
  assert.deepEqual(sent[0]!.payload.slice(12), new TextEncoder().encode(keys));
  const receipt = new Uint8Array(12);
  receipt[0] = keys.length;
  reply(sent[0]!, receipt);
  await written;
  const first = client.writeRttDown(address, 'a', 1, true);
  const second = client.writeRttDown(address, 'b', 1, true);
  assert.equal(sent.length, 2);
  receipt[0] = 1;
  reply(sent[1]!, receipt);
  await first;
  assert.equal(sent[2]!.payload[12], 98);
  reply(sent[2]!, receipt);
  await second;
  const decoder = new TextDecoder();
  const bytes = new TextEncoder().encode('中\r\n');
  for (const [part, expected] of [[bytes.slice(0, 2), ''], [bytes.slice(2), '中\r\n']] as const) {
    const read = client.pollRttUp(address, 1, () => true, decoder);
    receipt[0] = part.length;
    reply(sent.at(-1)!, Uint8Array.of(...receipt, ...part));
    assert.equal(await read, expected);
  }
});

test('ARM sampling rejects excess regions and never publishes partial or wrong-width frames', async () => {
  const { client, sent, reply, batches, errors } = mockCortexSession();
  const region = { addr: 0x20000000, bytes: 4 };
  for (const regions of [[], Array(17).fill(region), [{ ...region, bytes: 4092 }],
    [{ addr: 0xfffffffc, bytes: 8 }], [{ ...region, bytes: 2 }]]) {
    await assert.rejects(client.startPeriodicSampling(regions), /sampling/);
  }
  assert.equal(sent.length, 0);
  await client.startPeriodicSampling([region]);
  const payload = new Uint8Array(32);
  const view = new DataView(payload.buffer);
  view.setUint32(0, 1000000, true);
  view.setUint16(4, 4, true);
  view.setUint16(8, 2, true);
  client.receive({ ...sent[0]!, flags: ProbeXFlags.STREAM_MORE, payload });
  await Promise.resolve();
  assert.equal(sent[1]!.payload.length, 0);
  reply(sent[1]!);
  await client.stopPeriodicSampling();
  await client.startPeriodicSampling([{ ...region, bytes: 8 }]);
  view.setUint16(8, 1, true);
  client.receive({ ...sent[2]!, flags: ProbeXFlags.STREAM, payload });
  assert.equal(errors.length, 2);
  assert.equal(batches.length, 0);
  assert.equal(client.getSession()?.streaming, false);
});

test('Cortex memory never wraps invalid addresses or writes a partial word to a different AP', async () => {
  const { client, sent, reply } = mockCortexSession();
  for (const addr of [-1, 0.5, NaN, 0xffffffff, 0x100000000]) {
    await assert.rejects(client.readMemory(addr, 2), /read range/);
    await assert.rejects(client.writeMemory(addr, new Uint8Array(2)), /write range/);
  }
  assert.equal(sent.length, 0);
  const write = client.writeMemory(0x20000001, Uint8Array.of(0x55));
  assert.equal(sent[0]!.opcode, ProbeXArmOp.MEM_READ);
  const change = client.selectTargetCore(3);
  await new Promise(resolve => setTimeout(resolve, 0));
  reply(sent[1]!, Uint8Array.of(1, 0, 0, 0));
  await change;
  reply(sent[0]!, new Uint8Array(4));
  await assert.rejects(write, /target changed/);
  assert.equal(sent.length, 2);
});

test('Cortex split reads stop if the original transport is replaced', async () => {
  const { client, sent, reply } = mockCortexSession();
  const read = client.readMemory(0x20000000, 8192);
  client.setAttachedArm();
  reply(sent[0]!, new Uint8Array(8160));
  await assert.rejects(read, /target changed/);
  assert.equal(sent.length, 1);
});

test('failed WebUSB installation retains the dirty point ID until firmware confirms cleanup', async () => {
  const { client, sent, reply } = mockCortexSession();
  const receipt = (action: number, token: number, status: number, detail: number) => {
    const bytes = new Uint8Array(32);
    bytes.set([action, status, 0, 4, token]);
    bytes[28] = detail;
    reply(sent.at(-1)!, bytes);
  };
  Object.assign(client, { armWord: async () => 0x21 });
  const install = client.installBreakpoint(0x8000100, 42);
  await Promise.resolve();
  receipt(7, 1, 1, 1);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(sent[1]!.payload[0], 8);
  assert.equal(sent[1]!.payload[12], 1);
  receipt(8, 2, 1, 1);
  await assert.rejects(install, /cleanup pending/);
  const cleanup = client.clearCortexDebugPoints();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(sent[2]!.payload[0], 8);
  assert.equal(sent[2]!.payload[12], 1);
  receipt(8, 3, 0, 1);
  await cleanup;
  await client.clearCortexDebugPoints();
  assert.equal(sent.length, 3);
});

test('a scriptless M85 with TrustZone disabled uses the Cortex view through reset and release', async () => {
  for (const mode of ['passive', 'debug'] as const) {
    const { client, target } = mockCortexSession();
    Object.assign(target.device, { core: 'Cortex-M85', processor: 'CPU0' });
    target.device.coreProfile.trustZone = 'optional';
    target.securityState = 'disabled';
    client.setDetached();
    const actions: string[] = [];
    Object.assign(client, { async scriptCommand(request: import('../src/engine/webCortex').ScriptRequest) {
      actions.push(request.action);
      if (request.action === 'attach') {
        assert.equal(request.target.securityState, 'disabled');
        assert.equal(request.target.packId, target.packId);
        return 0x2ba01477;
      }
      return 0;
    } });
    await client.attachTransport(Link.ArmSwd, 1_000_000, mode);
    await client.resetHalt();
    await client.releaseTransport();
    assert.deepEqual(actions, ['attach', 'resetHalt', 'disconnect']);
  }
});

test('passive attach requires a reviewed built-in script and the default security view', async () => {
  for (const [builtin, reviewed, secure] of [[false, true, false], [true, false, false], [true, true, true]]) {
    const { client, sent, target } = mockCortexSession(Link.ArmSwd, undefined, builtin, 'webusb', 'STM32F407VE');
    Object.assign(target.device, {
      vendor: 'STMicroelectronics', family: 'STM32F407', core: 'Cortex-M4', hasScript: true,
      canSkipScriptOnPassiveAttach: reviewed,
    });
    if (secure) target.securityState = 'secure';
    client.setDetached();
    await assert.rejects(client.attachTransport(Link.ArmSwd, 1_000_000, 'passive'), /Connect and Halt/);
    assert.equal(sent.length, 0);
  }
});

test('SWD attach selects the requested DP and waits for both power acknowledgements', async () => {
  for (const target of [undefined, 0x12345677, 'STM32F407VE', 'STM32H750VBTx'] as const) {
    const f407 = target === 'STM32F407VE';
    const { client, sent, reply, target: profile } = typeof target === 'string'
      ? mockCortexSession(Link.ArmSwd, undefined, true, 'webusb', target)
      : mockCortexSession(Link.ArmSwd, target);
    if (typeof target === 'string') Object.assign(profile.device, {
      vendor: 'STMicroelectronics', family: f407 ? 'STM32F407' : 'STM32H750',
      core: f407 ? 'Cortex-M4' : 'Cortex-M7', processor: null, hasScript: true, canSkipScriptOnPassiveAttach: true,
    });
    client.setDetached();
    const attached = client.attachTransport(Link.ArmSwd, 1_000_000, 'passive');
    const tick = () => new Promise(resolve => setTimeout(resolve, 0));
    await tick();
    const first = sent[0]!;
    if (typeof target === 'number') {
      assert.equal(first.opcode, ProbeXArmOp.EXECUTE_DAP_BATCH);
      assert.equal(hex(first.payload), '40420f000300010007087756341201000000');
      reply(first, Buffer.from('0100ffff00000000010000007724a02b77563412', 'hex'));
    } else {
      assert.equal(first.opcode, ProbeXArmOp.PROBE_SWD);
      reply(first, Buffer.from('010000007724a02b', 'hex'));
    }
    for (const body of ['000000001e000000', '0800000000000000', '0400000000000050']) {
      await tick();
      const frame = sent.at(-1)!;
      assert.equal(frame.opcode, ProbeXArmOp.TRANSFER_SWD);
      assert.equal(hex(frame.payload), '40420f00' + body);
      reply(frame, Uint8Array.of(1, 0, 0, 0));
    }
    for (const status of [0x70, 0xf0]) {
      await new Promise(resolve => setTimeout(resolve, 5));
      assert.equal(client.getSession()?.activeTransport, null);
      const frame = sent.at(-1)!;
      assert.equal(hex(frame.payload), '40420f0006000000');
      reply(frame, Uint8Array.of(1, 0, 0, 0, 0, 0, 0, status));
    }
    assert.equal((await attached).idcodeOrDpidr, 0x2ba02477);
    assert.equal(sent.length, 6);
  }
});

test('SWD attach never falls back to another DP on unconfirmed TARGETSEL', async () => {
  for (const receipt of ['0100ffff00000000010000007724a02b77563422', '0100ffff', '0100ffff00000000010100007724a02b77563412']) {
    const { client, sent, reply } = mockCortexSession(Link.ArmSwd, 0x12345677);
    client.setDetached();
    const rejected = assert.rejects(client.attachTransport(Link.ArmSwd, 1_000_000), /TARGETSEL/);
    await new Promise(resolve => setTimeout(resolve, 0));
    reply(sent[0]!, Buffer.from(receipt, 'hex'));
    await rejected;
    assert.equal(sent.length, 1);
    assert.equal(client.getSession()?.activeTransport, null);
  }
  const { client, sent } = mockCortexSession(Link.ArmSwd, 0xffffffff);
  client.setDetached();
  await assert.rejects(client.attachTransport(Link.ArmSwd, 1_000_000), /TARGETSEL/);
  assert.equal(sent.length, 0);
});

test('register batches and PRIMASK RMW cannot cross AP changes', async () => {
  for (const write of [true, false]) {
    const { client, sent, reply } = mockCortexSession();
    const result = write ? client.writeCoreRegister('PRIMASK', 1) : client.readCoreRegisters();
    const change = client.selectTargetCore(3);
    await new Promise(resolve => setTimeout(resolve, 0));
    reply(sent[1]!, Uint8Array.of(1, 0, 0, 0));
    await change;
    const count = write ? 1 : 16;
    const payload = new Uint8Array(1 + 5 * count);
    payload[0] = count;
    reply(sent[0]!, payload);
    await assert.rejects(result, /target changed/);
    assert.equal(sent.length, 2);
  }
});

test('only STM32 loader commands use the programming lease during a Desktop download', async () => {
  const transport = new ProbeXTauriUsbTransport();
  Object.defineProperty(transport, 'usbSessionId', { value: 42 });
  transport.programming = async () => {};
  const calls: boolean[] = [];
  const previous = Object.getOwnPropertyDescriptor(globalThis, '__TAURI_INTERNALS__');
  try {
    Object.defineProperty(globalThis, '__TAURI_INTERNALS__', { configurable: true, value: {
      invoke: async (command: string, args: { programming: boolean }) => {
        assert.equal(command, 'cortex_debug_arm');
        calls.push(args.programming);
        return { pc: 0x08000100 };
      },
    } });
    const client = new ProbeXSessionClient(transport, {
      targetChipId: () => 'stm32f103zet6', onSessionUpdate() {}, onWireLog() {}, onPeriodicBatch() {},
      onMetricsDelta() {}, onDisconnected() {},
    });
    Object.assign(client, { session: { activeTransport: { arch: 'ARM_CORTEX_M', kind: Link.ArmSwd, clockHz: 1_000_000 } } });
    await client.halt();
    await client.programming(true);
    await client.halt();
    await client.programming(false);
    await client.halt();
    assert.deepEqual(calls, [false, true, false]);
  } finally {
    if (previous) Object.defineProperty(globalThis, '__TAURI_INTERNALS__', previous);
    else Reflect.deleteProperty(globalThis, '__TAURI_INTERNALS__');
  }
});

test('WebUSB Flash owns the detached link and preserves partial DAP receipts', async () => {
  const { client, sent, reply } = mockCortexSession(Link.ArmSwd, undefined, true);
  const exchange = () => client.cortexExchange(ProbeXTunnel.ArmCoreSight, ProbeXArmOp.EXECUTE_DAP_BATCH, Uint8Array.of(1), 1000);
  await assert.rejects(client.programming(true), /busy/);
  client.setDetached();
  await assert.rejects(exchange(), /lease/);
  await client.programming(true);
  await assert.rejects(client.programming(true), /busy/);
  await assert.rejects(client.request(ProbeXTunnel.Control, ProbeXControlOp.RELEASE), /in progress/);
  await assert.rejects(client.cortexExchange(ProbeXTunnel.Control, ProbeXControlOp.CONFIGURE, new Uint8Array(), 1000), /lease/);
  const pending = exchange();
  await assert.rejects(exchange(), /lease/);
  assert.equal(sent.length, 1);
  const payload = Uint8Array.of(1, 2, 3, 4);
  client.receive({ ...sent[0]!, flags: ProbeXFlags.RESP | ProbeXFlags.ERROR, aux: 1, payload });
  assert.deepEqual(await pending, { status: 1, body: payload });
  await client.programming(false);
  await assert.rejects(exchange(), /lease/);
  const ordinary = client.request(ProbeXTunnel.Control, ProbeXControlOp.RELEASE);
  reply(sent[1]!);
  await ordinary;
});

test('WebUSB and Desktop use the device TAP and reject invalid JTAG replies', async () => {
  for (const link of ['webusb', 'tauri-usb'] as const) {
    const { client, sent, reply } = mockCortexSession(Link.ArmJtag, undefined, false, link);
    client.setDetached();
    for (const raw of [[], [0, 0, 0, 0], [255, 255, 255, 255], [119, 4, 160, 59, 0]]) {
      const attach = client.attachTransport(Link.ArmJtag, 1_000_000);
      assert.equal(sent.at(-1)!.payload[4], 5);
      reply(sent.at(-1)!, Uint8Array.from(raw));
      await assert.rejects(attach, /Invalid JTAG IDCODE/);
      assert.equal(client.getSession()?.activeTransport, null);
    }
    const attach = client.attachTransport(Link.ArmJtag, 1_000_000);
    reply(sent.at(-1)!, Uint8Array.of(0x77, 4, 0xa0, 0x3b));
    assert.equal((await attach).idcodeOrDpidr, 0x3ba00477);
  }
});

test('built-in JTAG attach uses the selected Flash bank TAP configuration', async () => {
  const { client, sent, reply } = mockCortexSession(Link.ArmJtag, undefined, true);
  client.setDetached();
  const attaching = client.attachTransport(Link.ArmJtag, 1_000_000);
  assert.equal(sent[0]!.opcode, ProbeXArmOp.ATTACH_JTAG);
  assert.equal(sent[0]!.payload[4], 18);
  reply(sent[0]!, Uint8Array.of(0x77, 0x14, 0xa0, 0x2b));
  assert.equal((await attaching).kind, Link.ArmJtag);
});

test('Desktop and WebUSB use the same Cortex script transitions and roll back a closed secondary AP', async t => {
  const { deviceCapabilities } = await import('../src/engine/deviceCapabilities');
  const { buildImportedCores } = await import('../src/engine/cortexPackRegistry');
  const device = {
    vendor: 'NXP', family: 'LPC55', name: 'LPC55S69JBD100', core: 'Cortex-M33', processor: 'cm33_core0', ap: 0,
    coreProfile: {
      name: 'Cortex-M33', architecture: 'armv8-m', trustZone: 'optional', fpu: 'optional',
      dsp: 'optional', helium: 'no', cache: 'no', dataWatchpoints: 'full', cpuidPart: 0xd21,
    },
    jtagDebug: false, banks: [{ name: 'LPC55XX_640.FLM', start: 0, size: 622592, default: true }],
    hasScript: true, hasDfpFlash: false,
    debugCores: [{ core: 'Cortex-M33', processor: 'cm33_core1', ap: 1, hasScript: true }],
  } satisfies import('../src/engine/cortexEngine').CortexCatalogDevice;
  const target = registerImportedCortexTarget(BUILTIN_CORTEX, device, 'disabled', {}, buildImportedCores(device, []));
  const override = (where: object, name: string, value: unknown) => {
    const original = Object.getOwnPropertyDescriptor(where, name);
    Object.defineProperty(where, name, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(where, name, original);
      else Reflect.deleteProperty(where, name);
    });
  };
  const log: string[] = [];
  let denied = true;
  type Request = import('../src/engine/webCortex').ScriptRequest;
  function execute(request: Request) {
    if (request.action === 'attach') {
      log.push(request.target.processor!);
      assert.equal(request.target.securityState, request.target.ap === 0 ? 'disabled' : undefined);
      assert.equal(request.target.processor, 'cm33_core' + request.target.ap);
      if (denied && request.target.ap) throw Error('CPU1 closed');
      return 0x2ba01477;
    }
    log.push(request.action);
    return request.action === 'resetHalt' ? 256 : 0;
  }
  override(globalThis, '__TAURI_INTERNALS__', {
    invoke(command: string, args: { request: Request; action: string }) {
      if (command === 'cortex_lifecycle') return execute(args.request);
      assert.equal(command, 'cortex_debug_arm');
      return Promise.resolve({ pc: 256, halted: true });
    },
  });
  override(globalThis, 'fetch', async () => new Response(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)));
  if (!Reflect.has(WebAssembly, 'Suspending')) override(WebAssembly, 'Suspending', class {});
  if (!Reflect.has(WebAssembly, 'promising')) override(WebAssembly, 'promising', () => {});
  override(globalThis, 'Worker', class {
    onmessage!: (event: {data: unknown}) => void;
    postMessage({request}: {request: Request}) {
      try { this.onmessage({data: {kind: 'done', value: execute(request)}}); }
      catch (error) { this.onmessage({data: {kind: 'done', error: String(error)}}); }
    }
    terminate() {}
  });
  for (const link of ['webusb', 'tauri-usb'] as const) {
    denied = true;
    log.length = 0;
    const transport: IProbeXFrameTransport = link === 'webusb' ? {
      label: 'Mock', linkKind: link, isOpen: () => true, async open() {}, async close() {},
      async sendFrame() { assert.fail('Unexpected generic attach or release'); },
    } : new ProbeXTauriUsbTransport();
    Object.defineProperty(transport, 'usbSessionId', {value: 42});
    const client = new ProbeXSessionClient(transport, {
      targetChipId: () => target.id, onSessionUpdate() {}, onWireLog() {}, onPeriodicBatch() {},
      onMetricsDelta() {}, onDisconnected() {},
    });
    Object.assign(client, {
      session: { link, activeTransport: null, streaming: false, transports: [
        { kind: Link.ArmSwd, available: true, supportedFrequenciesHz: [1_000_000] },
      ] },
      webArmCommand: async (action: number) => ({ pc: 256, dhcsr: action === 3 ? 0 : 1 << 17 }),
    });
    const pending = client.attachTransport(Link.ArmSwd, 1_000_000);
    await Promise.all([
      pending,
      assert.rejects(client.attachTransport(Link.ArmSwd, 1_000_000), /script in progress/),
      assert.rejects(client.releaseTransport(), /script in progress/),
    ]);
    assert.equal(deviceCapabilities(target.id, client.getSession(), 0).canDownload, true);
    await client.halt();
    await client.pollTargetHalted();
    await client.resume();
    assert.equal(log.at(-1), link === 'tauri-usb' ? 'afterHalt' : 'beforeGo');
    await client.halt();
    await client.step();
    assert.equal((await client.resetHalt()).pc, 256);
    await assert.rejects(client.selectTargetCore(1), /CPU1 closed/);
    assert.equal(client.getActiveCoreIndex(), 0);
    denied = false;
    await client.selectTargetCore(1);
    assert.equal(client.getActiveCoreIndex(), 1);
    const caps = deviceCapabilities(target.id, client.getSession(), 1);
    assert.equal(caps.runControl, true);
    assert.equal(caps.loader, undefined);
    assert.equal(caps.canLoadRam, false);
    assert.equal(caps.canDownload, false);
    await client.releaseTransport();
    await client.attachTransport(Link.ArmSwd, 1_000_000);
    await client.releaseTransport();
    assert.deepEqual(log, ['cm33_core0', 'afterHalt', 'beforeGo', 'afterHalt', 'beforeGo', 'afterHalt',
      'resetHalt', 'disconnect', 'cm33_core1', 'cm33_core0', 'disconnect', 'cm33_core1', 'disconnect',
      'cm33_core0', 'disconnect']);
  }
});

test('MEM-AP snapshot reads IDR and CSW on the same AP and checks both receipts', async () => {
  const { buildArmApSnapshot, parseArmApSnapshot } = await import('../src/engine/protocol/arm');
  for (const link of [Link.ArmSwd, Link.ArmJtag]) {
    const body = buildArmApSnapshot(1000000, link, 3);
    assert.deepEqual([...body.slice(4)], [link,0,2,0,6,8,3,3,0xfc,0,0,0,0,0,6,8,3,3,0,0,0,0,0,0]);
  }
  assert.throws(() => buildArmApSnapshot(1000000, Link.ArmSwd, 256));
  const data = new Uint8Array(32);
  data.set([2, 0, 255, 255]);
  data[8] = data[20] = 1;
  new DataView(data.buffer).setUint32(12, 0x24770011, true);
  new DataView(data.buffer).setUint32(24, 0x40800042, true);
  assert.deepEqual(parseArmApSnapshot(data), [0x24770011, 0x40800042]);
  for (const offset of [0, 2, 8, 9, 16, 20, 21, 28]) {
    const bad = data.slice();
    bad[offset] = bad[offset]! ^ 1;
    assert.throws(() => parseArmApSnapshot(bad));
  }
  assert.throws(() => parseArmApSnapshot(data.slice(0,20)));
});

test('completed WebUSB step clears only C_STEP, retaining mask and halt evidence', async () => {
  for (const status of [0x30007, 0x3000f, 0x30003, 0x2030007, 0xb0007]) {
    const {client, sent, reply} = mockCortexSession();
    const writes: number[][] = [];
    Object.assign(client, {
      armWord: async () => status & ~4,
      armWriteWord: async (...args: number[]) => { writes.push(args); },
    });
    const pending = client.step();
    const response = new Uint8Array(32);
    response.set([4, 0, 0, 12, 1]);
    new DataView(response.buffer).setUint32(16, status, true);
    reply(sent[0]!, response);
    await pending;
    assert.equal(sent.length, 1);
    assert.deepEqual(writes, status === 0x30007 || status === 0x3000f
      ? [[0xe000edf0, 0xa05f0003 + (status & 8)]] : []);
  }
});

test('WebUSB releases only the FPB enable it acquired after the last point', async () => {
  for (const enabled of [0, 1]) {
    const {client} = mockCortexSession();
    let ctrl = 0x20 | enabled;
    Object.assign(client, {
      armWord: async () => ctrl,
      armWriteWord: async (addr: number, value: number) => {
        assert.equal(addr, 0xe0002000);
        assert.equal(value, 2);
        ctrl &= ~1;
      },
      webArmCommand: async () => { ctrl |= 1; return {token: 1, detail: 1}; },
    });
    await client.installBreakpoint(0x8000010, 1);
    await client.installBreakpoint(0x8000012, 2);
    await client.removeBreakpoint(1);
    assert.equal(ctrl, 0x21);
    await client.removeBreakpoint(2);
    assert.equal(ctrl, 0x20 | enabled);
  }
});

test('Scope chooses hardware capture by link, window and cadence', () => {
  const one = [{addr: 0x20000000, bytes: 4}];
  assert.equal(armScopeSource(Link.ArmSwd, 30000000, one, 100), 'probe');
  assert.equal(armScopeSource(Link.ArmSwd, 10000000, one, 100), 'burst');
  assert.equal(armScopeSource(Link.ArmJtag, 20000000, one, 100), 'probe');
  assert.equal(armScopeSource(Link.ArmJtag, 20000000, [{addr: 0x2000000c, bytes: 8}], 100), 'host');
});

test('SWD bursts rotate tags and drain the last batch without a continuous STOP', async () => {
  const {client, sent, batches} = mockCortexSession();
  await client.startPeriodicSampling([{addr: 0x20000000, bytes: 4}], 1000, 16, true);
  assert.equal(client.getSession()?.sampleSource, 'burst');
  assert.equal(new DataView(sent[0]!.payload.slice().buffer).getUint16(5, true), 100);
  const payload = new Uint8Array(32);
  const data = new DataView(payload.buffer);
  data.setUint32(0, 1000000, true);
  data.setUint16(4, 4, true);
  data.setUint16(8, 1, true);
  data.setBigUint64(20, 100n, true);
  const finish = (i: number) => client.receive({...sent[i]!, flags: ProbeXFlags.STREAM, payload});
  finish(0);
  assert.notEqual(sent[0]!.tag, sent[1]!.tag);
  finish(0);
  assert.equal(batches.length, 1);
  const stopped = client.stopPeriodicSampling();
  finish(1);
  await stopped;
  assert.equal(sent.length, 2);
  assert.equal(batches.length, 2);
  assert.equal(client.getSession()?.streaming, false);
});

test('Slow JTAG polls on host and drops outstanding reads on stop', async () => {
  const {client, sent, batches} = mockCortexSession(Link.ArmJtag);
  let complete!: (data: Uint8Array) => void;
  client.readMemory = () => new Promise(resolve => { complete = resolve; });
  await client.startPeriodicSampling([{addr: 0x20000000, bytes: 4}], 1000, 16, true);
  assert.equal(client.getSession()?.sampleSource, 'host');
  const stopped = client.stopPeriodicSampling();
  complete(new Uint8Array(4));
  await stopped;
  assert.equal(sent.length + batches.length, 0);
  assert.equal(client.getSession()?.streaming, false);
});

test('fast JTAG batches only after the probe advertises WAIT recovery', async () => {
  for (const flags of [undefined, 0x4000, 0xc000]) {
    const { client, sent, reply } = mockCortexSession(Link.ArmJtag);
    client.setDetached();
    const attached = client.attachTransport(Link.ArmJtag, 10_000_000);
    assert.equal(sent[0]!.opcode, ProbeXArmOp.GET_DFP_CAPS);
    if (flags === undefined) {
      client.receive({ ...sent[0]!, flags: ProbeXFlags.RESP | ProbeXFlags.ERROR, aux: ProbeXStatus.UNSUPPORTED_OPCODE });
    } else {
      reply(sent[0]!, Uint8Array.of(1, 16, 0, 0, 0, 0, 0, flags >> 8, 32, 78, 0, 0));
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(sent[1]!.opcode, ProbeXArmOp.ATTACH_JTAG);
    reply(sent[1]!, Uint8Array.of(0x77, 0x14, 0xa0, 0x2b));
    await attached;
    const registers = client.readCoreRegisters();
    for (const count of flags === 0xc000 ? [20] : Array(20).fill(1)) {
      await new Promise(resolve => setImmediate(resolve));
      const frame = sent.at(-1)!;
      assert.equal(frame.payload[5], count);
      const data = new Uint8Array(1 + count * 5);
      data[0] = count;
      for (let i = 0; i < count; i++) data[i * 5 + 2] = frame.payload[7 + i * 6]!;
      reply(frame, data);
    }
    const result = await registers;
    assert.equal(result.PC, 15);
    assert.equal(result.PSP, 18);
    assert.equal(result.PRIMASK, 0);
  }
});

test('fast JTAG reads core registers individually, preserves selector order and stops on failure', async () => {
  for (const hz of [10_000_000, 20_000_000]) {
    const { client, sent, reply } = mockCortexSession(Link.ArmJtag);
    client.getSession()!.activeTransport!.clockHz = hz;
    const registers = client.readCoreRegisters();
    for (const selector of [...Array.from({length: 19}, (_, i) => i), 20]) {
      await new Promise(resolve => setTimeout(resolve, 0));
      const frame = sent.at(-1)!;
      assert.equal(frame.opcode, ProbeXArmOp.CORE_REGISTER_BATCH);
      assert.equal(new DataView(frame.payload.slice().buffer).getUint32(0, true), hz);
      assert.deepEqual([...frame.payload.slice(5, 8)], [1, 0, selector]);
      reply(frame, Uint8Array.of(1, 0, selector, 0, 0, 0));
    }
    assert.equal((await registers).PC, 15);
    const failed = assert.rejects(client.readCoreRegisters(), /selector 0/);
    await new Promise(resolve => setTimeout(resolve, 0));
    reply(sent.at(-1)!, Uint8Array.of(1, 1, 0, 0, 0, 0));
    await failed;
    assert.equal(sent.length, 21);
  }
});

test('target loss renews HELLO on the open probe before reattaching without replaying writes', async () => {
  const { client, sent, reply } = mockCortexSession(Link.ArmJtag);
  client.setDetached();
  client.markTargetLost();
  assert.equal(sent.length, 0);
  const failed = assert.rejects(client.attachTransport(Link.ArmJtag, 1000000), /HELLO/);
  assert.equal(sent[0]!.tunnelId, ProbeXTunnel.Control);
  assert.equal(sent[0]!.opcode, ProbeXControlOp.HELLO);
  reply(sent[0]!);
  await failed;
  assert.equal(client.getSession()?.targetLost, true);
  const attached = client.attachTransport(Link.ArmJtag, 1000000);
  const hello = new Uint8Array(13);
  hello[0] = 2;
  reply(sent[1]!, hello);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent.map(f => f.opcode), [ProbeXControlOp.HELLO, ProbeXControlOp.HELLO, ProbeXArmOp.ATTACH_JTAG]);
  reply(sent[2]!, Uint8Array.of(0x77, 0x14, 0xa0, 0x2b));
  await attached;
  assert.equal(client.getSession()?.targetLost, false);
});

test('native range ownership follows install tokens, never the MATCHED bitmap', async () => {
  const { client } = mockCortexSession();
  const requests: unknown[] = [];
  let conflict = true;
  Object.assign(client, { desktopCortexDebug: async (action: string, args: { pointOp: unknown }) => {
    if (action === 'native_caps') return 0x1ffe;
    assert.equal(action, 'native_point');
    requests.push(args.pointOp);
    return { primary: conflict ? 6 : 0, cleanup: 0, token: 17, detail: 0x40000 | (conflict ? 0 : 0x104) };
  } });
  await assert.rejects(client.installWatchpoint(0x20000001, 32, 'rw'));
  await assert.rejects(client.installWatchpoint(0x20000000, 32, 'rw'), /install failed/);
  await client.removeWatchpoint();
  assert.equal(requests.length, 1);
  conflict = false;
  await client.installWatchpoint(0x20000000, 32, 'rw');
  await client.removeWatchpoint();
  assert.deepEqual(requests.slice(1), [
    { Install: { kind: 'Access', address: 0x20000000, size: 32 } }, { Remove: { point_id: 17 } },
  ]);
});

test('legacy probe refuses linked ranges before MMIO', async () => {
  const { client, sent } = mockCortexSession();
  await assert.rejects(client.installWatchpoint(0x20000000, 8, 'write'), /firmware/);
  assert.equal(sent.length, 0);
});
