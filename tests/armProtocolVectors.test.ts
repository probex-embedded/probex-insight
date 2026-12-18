// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { registerImportedCortexTarget } from '../src/engine/cortexPackRegistry';
import { ProbeXSessionClient } from '../src/engine/probexClient';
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
  assert.throws(() => buildArmCoreRegBatchPayload(1_000_000, Array(17).fill({ kind: 0, selector: 0 })));
  assert.throws(() => parseArmCoreRegBatchResponse(Uint8Array.of(2, 0, 1, 2, 3, 4)));
  const reply = new Uint8Array(32);
  reply[0] = 3;
  assert.throws(() => parseArmNativeDebugResponse(reply, 2));
  reply[2] = 1;
  assert.throws(() => parseArmNativeDebugResponse(reply, 3));
});

function mockCortexSession(kind = Link.ArmSwd) {
  const target = registerImportedCortexTarget('a'.repeat(64), {
    vendor: 'Example', family: 'Dual', name: 'STUB_DUAL', core: 'Cortex-M7', processor: 'CM7', ap: 0,
    coreProfile: {
      name: 'Cortex-M7', architecture: 'armv7-m', trustZone: 'no', fpu: 'yes',
      dsp: 'yes', helium: 'no', cache: 'yes', dataWatchpoints: 'full', cpuidPart: 0xc27,
    },
    jtagDebug: true, banks: [], hasScript: false, hasDfpFlash: false,
  }, undefined, {}, [[0, 'CM7'], [3, 'CM4']]);
  const sent: ProbeXFrame[] = [];
  const streamDepth: boolean[] = [];
  const batches: ProbeXPeriodicSampleBatch[] = [];
  const errors: string[] = [];
  const transport: IProbeXFrameTransport = {
    label: 'Mock ProbeX', linkKind: 'webusb', isOpen: () => true,
    async open() {}, async close() {},
    async sendFrame(bytes) { sent.push(decodeProbeXFrame(bytes)!); },
    setStreaming(value) { streamDepth.push(value); },
  };
  class TestSession extends ProbeXSessionClient {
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
  return { client, sent, streamDepth, batches, errors, reply };
}

test('Cortex-M WebUSB AP changes follow the firmware wire format and require a valid ACK', async () => {
  for (const kind of [Link.ArmSwd, Link.ArmJtag]) {
    const { client, sent, reply } = mockCortexSession(kind);
    const selecting = client.selectTargetCore(3);
    await Promise.resolve(); // clearArmWatches before issuing DP SELECT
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
    await Promise.resolve();
    reply(sent[1]!, Uint8Array.of(0, 0, 0, 0));
    await rejected;
    assert.equal(client.getActiveCoreIndex(), 3);
  }
});

test('Cortex-M Scope pins AP3 and ignores stale data, errors and final frames across restart', async () => {
  const { client, sent, streamDepth, batches, errors, reply } = mockCortexSession();
  const regions = [{ addr: 0x20000000, bytes: 4 }];
  const select = client.selectTargetCore(3);
  await Promise.resolve();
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
