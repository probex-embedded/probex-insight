// SPDX-License-Identifier: BSD-3-Clause
import { mockSwoPlanner, rates20And50, rates50 } from './swoPlannerMock';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { ProbeXSessionClient, ProbeXTauriUsbTransport, type ProbeXClientCallbacks, type ProbeXDiscoveredSession } from '../src/engine/probexClient';
import {
  decodeProbeXFrame, encodeProbeXFrame, parseRiscvInterfaceInfoResponse, ProbeXArmOp, ProbeXDebugTransportKind as Link,
  ProbeXFlags, type ProbeXFrame, ProbeXRiscvOp, ProbeXStatus, PROBEX_USB_PID, PROBEX_USB_VID,
} from '../src/engine/probexProtocol';
import { WaveformRingBuffer } from '../src/engine/waveformRingBuffer';
import { scopeLayout } from '../src/engine/watchTypes';
import { scopeFrameSamples, scopeRatesFor, scopePeriodsUs } from '../src/engine/scopeRates';
import { rvCapabilities } from '../src/engine/rvCapabilities';
import { emptyElf } from '../src/engine/workbenchSnapshot';
import { useI18nStore } from '../src/i18n';
import { mergeLanProbes, registerTcpEndpoint } from '../src/services/lanDiscovery';
import { telemetryBus } from '../src/services/telemetryBus';
import { useDebugStore, useFirmwareStore, useSessionStore, useUiStore } from '../src/stores';

Object.defineProperty(globalThis, 'localStorage', {
  value: { getItem: () => null, setItem() {}, removeItem() {} }, configurable: true,
});
const {
  connectProbeX, connectUnderReset, disconnectProbeX, ensureProbeTransports,
  handlePeriodicProbeBatch, probeEntryBusy, requestWebUsbProbe, selectProbeSerial, togglePeriodicStream,
} = await import('../src/controllers/probeSessionController');

const { currentScopePlan, scopeRateWarning, selectScopePeriod, setChannelDisplay } = await import('../src/controllers/scopeSampling');
const { addScopeChannel, addEvaluatedWatch, watchedSpans, toggleWatchPlot, removeWatch, changeWatchType, toggleLiveRunningWatch } =
  await import('../src/controllers/debugExecutionController');

const tick = () => new Promise<void>(resolve => setImmediate(resolve));

const tickWord = { addr: 0x00204d14, bytes: 4 };

function scopeProbe(profileId = 7, clockHz = 10_000_000, kind = Link.RiscvJtag) {
  const sent: ProbeXFrame[] = [];
  const errors: string[] = [];
  class Session extends ProbeXSessionClient {
    attach() {
      this.session = {
        firmware: { profileId, version: '0.5.0' }, streaming: false, streamSamplesRx: 0,
        activeTransport: { kind, clockHz, arch: 'RISCV_RV32', idcodeOrDpidr: 0x1000563d, rv: { periodic: true, sba: true } },
      } as ProbeXDiscoveredSession;
    }
    receive(frame: ProbeXFrame) { this.handleIncomingBytes(encodeProbeXFrame(frame)); }
  }
  const client = new Session({
    label: 'ProbeX', linkKind: 'tauri-usb', isOpen: () => true, async open() {}, async close() {},
    async sendFrame(bytes) { sent.push(decodeProbeXFrame(bytes)!); },
  }, {
    targetChipId: () => 'hpm5100evk', onSessionUpdate() {}, onWireLog() {}, onDisconnected() {}, onMetricsDelta() {},
    onSamplingError: error => errors.push(error), onPeriodicBatch: handlePeriodicProbeBatch,
  });
  client.attach();
  return { client, sent, errors };
}

// PERIODIC_REGION_DUMP numbers samples across frames. The header contains
// the first index in the frame and the probe timer runs at 480 MHz.
function samples(request: ProbeXFrame, seq: number, first: number, count: number, late = false): ProbeXFrame {
  const period = new DataView(request.payload.buffer, request.payload.byteOffset).getUint32(3, true);
  const payload = Buffer.alloc(20 + count * 12);
  payload.writeUInt16LE(seq);
  payload.writeUInt32LE(first, 2);
  payload.writeUInt32LE(480_000_000, 6);
  payload.writeUInt16LE(1, 10);
  payload.writeUInt16LE(count, 12);
  payload.writeUInt16LE(Number(late), 14);
  payload.writeUInt32LE(4, 16);
  for (let i = 0; i < count; i++) {
    payload.writeBigUInt64LE(BigInt(480_000_000 + (first + i) * period * 480), 20 + 12 * i);
    payload.writeUInt32LE(first + i, 28 + 12 * i);
  }
  return { ...request, flags: ProbeXFlags.STREAM_MORE, payload };
}

test('Ethernet 0.5.0 fixed JTAG uses exact clocks, DMI idle and the selected transport', () => {
  const rates = (clock: number, profile = 7, kind = Link.RiscvJtag) =>
    scopeRatesFor(scopeProbe(profile, clock, kind).client.getSession(), [tickWord]).periods;
  assert.deepEqual(rates(10_000_000), scopePeriodsUs.filter(us => us <= 819));
  assert.ok(rates(4_000_000).includes(1000));
  assert.ok(rates(8_192_000).includes(1000));
  assert.ok(!rates(8_193_000).includes(1000));
  assert.ok(!rates(1_000_000).includes(10_000));
  assert.ok(!rates(50_000_000).includes(200));
  assert.ok(rates(50_000_000).includes(100));
  assert.ok(!rates(12_500_000).includes(25)); // fractional TCK
  assert.ok(rates(10_000_000, 4).includes(10_000));
  assert.ok(rates(10_000_000, 7, Link.RiscvCjtag).includes(10_000));
  assert.ok(!rates(10_000_000, 7, Link.RiscvCjtag).includes(10));

  const session = scopeProbe().client.getSession()!;
  const info = new Uint8Array(41);
  info.set([7, 5, 0, 1], 20);
  session.activeTransport!.rv = rvCapabilities(parseRiscvInterfaceInfoResponse(info));
  assert.deepEqual(session.activeTransport!.rv!.dmi, { addressBits: 7, idle: 5, extraIdle: 1 });
  assert.ok(!scopeRatesFor(session, [tickWord]).periods.includes(5));
  assert.ok(scopeRatesFor(session, [tickWord]).periods.includes(8));
  assert.deepEqual(scopeRatesFor(null, [tickWord]).periods, scopePeriodsUs);
  assert.deepEqual(scopeRatesFor(session, []).periods, scopePeriodsUs);
});

test('Ethernet without the dual sampler bit keeps legacy and region-only builds separate', () => {
  const session = scopeProbe().client.getSession()!;
  const periods = (version: string) => {
    session.firmware.version = version;
    return scopeRatesFor(session, [tickWord]).periods;
  };
  for (const version of ['0.4.9', '0.5.0', '0.5.1-rc1', 'unknown', '']) {
    assert.ok(!periods(version).includes(1000));
    assert.ok(periods(version).includes(8));
  }
  for (const version of ['0.5.1', '0.5.10', '0.6.0', '1.0.0']) {
    assert.ok(periods(version).includes(10000));
    assert.ok(periods(version).includes(1000));
    assert.ok(!periods(version).includes(8), 'the generic sampler needs time for setup and teardown');
  }
  session.activeTransport!.clockHz = 100_000;
  assert.ok(!periods('0.5.1').includes(1000), 'the wire budget still applies at low TCK');
  assert.ok(periods('0.5.1').includes(10000));
});

function enableDualSampler(session: ProbeXDiscoveredSession, regions = false) {
  session.firmware.version = regions ? '0.5.2' : '0.5.1';
  const info = new Uint8Array(41);
  info[10] = 0x40; // SBA_ONLY
  info.set([7, 7, 0, 0], 20);
  info[25] = 8; // PERIODIC_REGION_DUMP
  info[29] = regions ? 3 : 1; // word 2, fixed word and optional fixed regions
  session.activeTransport!.rv = rvCapabilities(parseRiscvInterfaceInfoResponse(info));
}

test('Dual sampler routes by TCK and period, including the fixed counter boundary', () => {
  const session = scopeProbe().client.getSession()!;
  enableDualSampler(session);
  const rates = (hz: number, bytes = 4) => {
    session.activeTransport!.clockHz = hz;
    return scopeRatesFor(session, [{ bytes }]);
  };
  const at10 = rates(10e6);
  assert.deepEqual(at10.periods, scopePeriodsUs.filter(us => us !== 5));
  assert.deepEqual(at10.fixedPeriods, scopePeriodsUs.filter(us => us <= 819 && us !== 5));
  assert.match(scopeRateWarning(at10, 5, 'en-US')!, /125 kHz/);
  assert.ok(rates(5e6).fixedPeriods?.includes(1000));
  assert.ok(rates(8192000).fixedPeriods?.includes(1000));
  assert.ok(!rates(8193000).fixedPeriods?.includes(1000));
  assert.ok(rates(8193000).periods.includes(1000));
  assert.ok(!rates(12.5e6).periods.includes(25), 'fractional TCK inside the window is invalid');
  const at50 = rates(50e6);
  assert.ok(at50.fixedPeriods?.includes(5) && at50.fixedPeriods.includes(100));
  assert.equal(scopeRateWarning(at50, 5, 'en-US'), null);
  assert.ok(at50.periods.includes(200) && !at50.fixedPeriods?.includes(200));
  assert.ok(scopeRateWarning(at50, 200, 'en-US'));
  const pair = rates(10e6, 8);
  assert.deepEqual(pair.fixedPeriods, []);
  assert.ok(!pair.periods.includes(8) && pair.periods.includes(1000) && pair.periods.includes(10000));
  assert.match(scopeRateWarning(pair, 8, 'zh-CN')!, /降低采样频率/);
  assert.equal(rvCapabilities(parseRiscvInterfaceInfoResponse(new Uint8Array(25))).fixedWordWithRegionFallback, false);
});

test('Ethernet fixed region DMA budgets the merged spans, SBA guard and final status scan', () => {
  const session = scopeProbe(7, 20e6).client.getSession()!;
  enableDualSampler(session);
  const rates = (...sizes: number[]) => scopeRatesFor(session, sizes.map(bytes => ({ bytes })));
  assert.deepEqual(rates(16).fixedPeriods, []);
  enableDualSampler(session, true);
  const rv = session.activeTransport!.rv!;
  const four = rates(16);
  assert.equal(four.periods.at(-1), 20);
  assert.equal(scopeRateWarning(four, 20, 'zh-CN'), null);
  assert.equal(scopeFrameSamples(four, 20), 0);
  assert.equal(scopeFrameSamples(four, 1000), 16);
  assert.equal(rates(4, 4, 4, 4).periods.at(-1), 40);
  assert.equal(rates(4).periods.at(-1), 5);
  assert.deepEqual(rates(36).fixedPeriods, []);
  rv.dmi!.idle = 5;
  assert.equal(rates(4, 4, 4, 4).periods.at(-1), 25);
  rv.dmi!.extraIdle = 5;
  assert.ok(!rates(16).periods.includes(250));
  assert.ok(rates(16).periods.includes(500));
  session.activeTransport!.clockHz = 10e6;
  assert.deepEqual(rates(16).fixedPeriods, []);
});

test('Ethernet timer notifications cover slow presets without changing single-word high speed frames', () => {
  const session = scopeProbe(7, 20e6).client.getSession()!;
  enableDualSampler(session, true);
  const rv = session.activeTransport!.rv!;
  const rates = (...sizes: number[]) => scopeRatesFor(session, sizes.map(bytes => ({ bytes })));
  const fast = scopeFrameSamples(rates(4), 5);
  assert.ok(!rates(16).fixedPeriods?.includes(1000));
  const info = new Uint8Array(41);
  info.set([7, 7, 0, 0], 20);
  info[29] = 7;
  Object.assign(rv, rvCapabilities(parseRiscvInterfaceInfoResponse(info)));
  for (const plan of [rates(4), rates(16), rates(4, 4, 4, 4), rates(32)]) {
    assert.deepEqual(plan.periods, plan.fixedPeriods);
    for (const us of [500, 1000, 2000, 10000]) assert.ok(plan.periods.includes(us));
  }
  assert.equal(scopeFrameSamples(rates(4), 5), fast);
  assert.equal(scopeFrameSamples(rates(16), 10000), 1);
  assert.deepEqual(rates(36).fixedPeriods, []);
  session.activeTransport!.clockHz = 10e6;
  assert.deepEqual(rates(16).fixedPeriods, []);
});

test('Paced Ethernet uses exact wire budgets across all TCKs, periods and merged layouts', () => {
  const session = scopeProbe().client.getSession()!;
  const link = session.activeTransport!;
  const info = new Uint8Array(41);
  info.set([7, 7, 0, 0], 20);
  info[29] = 9; // fixed word + paced regions, independent of version and old 20 MHz flags
  link.rv = rvCapabilities(parseRiscvInterfaceInfoResponse(info));
  const rates = (...sizes: number[]) => scopeRatesFor(session, sizes.map(bytes => ({ bytes })));
  // TCK in kHz, minimum single-word scan, SBA scan, SBCS scan.
  const clocks = [
    ...[100, 200, 300, 400, 500, 1000, 2000, 3000, 4000, 5000, 6000].map(k => [k, 52, 56, 52] as const),
    [8000, 54, 56, 54], [10000, 54, 56, 54], [15000, 54, 56, 54], [20000, 56, 56, 54],
    [25000, 58, 58, 58], [30000, 58, 58, 58], [40000, 62, 62, 62], [50000, 66, 66, 66],
  ] as const;
  for (const [khz, word, scan, status] of clocks) {
    link.clockHz = khz * 1000;
    for (let n = 1; n <= 16; n++) {
      for (const sizes of [[4 * n], Array(n).fill(4)]) {
        const plan = rates(...sizes);
        const minimum = n === 1 ? word : (sizes.length === 1 ? n + 1 : 2 * n) * scan + status;
        const expected = scopePeriodsUs.filter(us => khz * us % 1000 === 0 && khz * us >= minimum * 1000);
        assert.deepEqual(plan.periods, expected, `${khz} kHz / ${sizes}`);
        assert.deepEqual(plan.fixedPeriods, expected);
        for (const period of expected) assert.equal(scopeRateWarning(plan, period, 'zh-CN'), null);
      }
    }
  }
  assert.equal(rates(4).periods.at(-1), 5);
  assert.equal(rates(16).periods.at(-1), 8);
  assert.equal(scopeFrameSamples(rates(4), 5), 0);
  assert.deepEqual(rates(68).periods, []);
  assert.deepEqual(rates(6).periods, []);
  link.rv.dmi!.extraIdle = 1;
  assert.deepEqual(rates(16).periods, []);
  assert.ok(rates(4).periods.includes(5));
  assert.ok(!rates(4).periods.includes(10000));
  link.rv.dmi!.addressBits = 6;
  assert.deepEqual(rates(4).periods, []);
});

test('OB budgets contiguous, scattered and burst reads using the merged regions', () => {
  const fastest = (clock: number, ...sizes: number[]) => scopeRatesFor(
    scopeProbe(4, clock).client.getSession(), sizes.map(bytes => ({ bytes })),
  ).periods.at(-1);
  assert.equal(fastest(10_000_000, 8), 25);
  assert.equal(fastest(10_000_000, 4, 4), 40);
  // A burst starts at five words. A four-word read takes the same
  // number of scans as a five-word burst.
  assert.equal(fastest(15_000_000, 16, 4), 100);
  assert.equal(fastest(15_000_000, 20, 4), 100);
});

test('OB accounts for slot bytes, negotiated payload and time to service USB', () => {
  const session = scopeProbe(4, 10e6).client.getSession()!;
  session.firmware.version = '0.5.1';
  session.activeTransport!.rv!.dmi = { idle: 7, addressBits: 7, extraIdle: 0 };
  const rates = () => scopeRatesFor(session, [tickWord]);
  assert.equal(rates().frameCapacity, 480);
  assert.equal(scopeRatesFor(session, [{ bytes: 64 }]).frameCapacity, 80);
  assert.equal(rates().periods.at(-1), 8);
  assert.match(scopeRateWarning(rates(), 8, 'zh-CN')!, /100 kHz.*迟到/);
  assert.equal(scopeRateWarning(rates(), 10, 'en-US'), null);
  assert.equal(scopeFrameSamples(rates(), 8), 96);
  session.activeTransport!.clockHz = 20e6;
  assert.equal(rates().periods.at(-1), 8);
  assert.equal(scopeFrameSamples(rates(), 8), 0);
  assert.equal(scopeRateWarning(rates(), 8, 'en-US'), null);
  session.activeTransport!.clockHz = 30e6;
  assert.equal(rates().periods.at(-1), 5, 'preserve the 5 us hardware timer');
  assert.equal(scopeFrameSamples(rates(), 5), 0);
  session.limits = { reqMax: 8180, respMax: 20 + 12 * 80, maxInFlight: 1, recommendedQueueDepth: 2 };
  assert.equal(rates().periods.at(-1), 10);
  session.hello = { ...session.hello, probePayloadMax: 20 + 12 * 20 };
  assert.equal(rates().periods.at(-1), 40);
  session.hello.probePayloadMax = 31;
  assert.deepEqual(rates().periods, []);
});

test('Ethernet streams retain every raw record, timestamp, late flag and final readout', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const saved = { ...telemetryBus }, session = useSessionStore.getState(), debug = useDebugStore.getState();
  t.after(() => {
    Object.assign(telemetryBus, saved);
    useSessionStore.setState(session);
    useDebugStore.setState(debug);
  });
  const { client, sent, errors } = scopeProbe();
  const ring = telemetryBus.waveformRing = new WaveformRingBuffer(64);
  telemetryBus.streamWatches = [{ name: 'tick', id: 't', address: tickWord.addr, type: 'u32',
    value: 0, prevValue: 0, color: '', plotEnabled: true }];
  telemetryBus.streamLayout = scopeLayout(telemetryBus.streamWatches);
  await client.startPeriodicSampling([tickWord], 500, 16, true);
  const request = sent[0]!;
  const body = Buffer.from(request.payload);
  assert.equal(body.readUInt32LE(3), 500);
  assert.equal(body.readBigUInt64LE(15), BigInt(tickWord.addr));
  telemetryBus.sampleMetrics = { seq: undefined, gaps: 0, late: 0 };
  telemetryBus.lastStreamStatsSyncMs = -Infinity;
  client.receive(samples(request, 65535, 0, 2));
  client.receive(samples(request, 0, 2, 2, true));
  t.mock.timers.tick(240);
  assert.deepEqual(useSessionStore.getState().sampleHealth, { rate: 2000, gaps: 0, late: 1 });
  assert.equal(ring.getCaptureCount(), 4);
  assert.equal(ring.getTimestampAt(3), 1001.5);
  assert.equal(useDebugStore.getState().samples.at(-1)?.values.t, 3);
  client.receive(samples(request, 2, 6, 1));
  t.mock.timers.tick(240);
  assert.equal(useSessionStore.getState().sampleHealth.gaps, 1);
  assert.equal(client.getSession()!.streamSamplesRx, 5);
  const stopping = client.stopPeriodicSampling();
  await tick();
  const cancel = sent.at(-1)!;
  assert.equal(cancel.opcode, ProbeXRiscvOp.CANCEL_MEMORY_STREAM);
  client.receive({ ...cancel, flags: ProbeXFlags.RESP });
  await stopping;
  assert.equal(client.getActiveStreamTag(), null);
  client.receive(samples(request, 3, 7, 1));
  assert.equal(ring.getCaptureCount(), 5);
  assert.deepEqual(errors, []);
});

test('A direct period request is never accelerated or retried after a probe error', async () => {
  for (const period of [10_000, 1000]) {
    const { client, sent, errors } = scopeProbe();
    await client.startPeriodicSampling([tickWord], period);
    assert.equal(Buffer.from(sent[0]!.payload).readUInt32LE(3), period);
    client.receive({ ...sent[0]!, flags: ProbeXFlags.RESP_ERROR, aux: ProbeXStatus.INVALID_ARGUMENT, payload: new Uint8Array() });
    assert.deepEqual(errors, ['INVALID_ARGUMENT']);
    assert.equal(sent.length, 1);
    assert.equal(client.getActiveStreamTag(), null);
    assert.equal(client.getSession()!.streaming, false);
  }
});

function liveScope(t: TestContext, clock = 10_000_000, profile = 7) {
  const saved = { ...telemetryBus }, sess = useSessionStore.getState(), dbg = useDebugStore.getState();
  const ui = useUiStore.getState(), fw = useFirmwareStore.getState(), locale = useI18nStore.getState().locale;
  t.after(() => {
    Object.assign(telemetryBus, saved);
    useSessionStore.setState(sess);
    useDebugStore.setState(dbg);
    useFirmwareStore.setState(fw);
    useUiStore.setState(ui);
    useI18nStore.setState({ locale });
  });
  const probe = scopeProbe(profile, clock);
  telemetryBus.probexClient = probe.client;
  telemetryBus.waveformRing = new WaveformRingBuffer(64);
  const elf = { ...emptyElf, header: { ...emptyElf.header, architecture: 'RISCV_RV32' as const } };
  useFirmwareStore.setState({ elf });
  useSessionStore.setState({ selectedChipId: 'hpm5100evk', activeCoreIndex: 0, probexSession: probe.client.getSession() });
  useDebugStore.setState({ snapshot: telemetryBus.resetSnapshotCache(elf).getSnapshot(), status: 'running', liveRunningWatch: false });
  useUiStore.setState({ samplePeriod: 1000, errorBanner: null });
  useI18nStore.setState({ locale: 'zh-CN' });
  return probe;
}

for (const [profile, clock, period, frame] of [
  [4, 10e6, 10_000, 1], [4, 10e6, 1000, 10], [4, 10e6, 100, 100],
  [4, 10e6, 20, 0], [4, 10e6, 10, 0], [4, 10e6, 8, 96],
  [4, 20e6, 8, 0], [7, 20e6, 5, 0], [7, 20e6, 1000, 16],
] as const) {
  test(`scope profile ${profile} at ${clock} Hz sends ${period} us with batch ${frame}`, t => {
    const { sent, client } = liveScope(t, clock, profile);
    const session = client.getSession()!;
    if (profile === 7) enableDualSampler(session);
    else session.activeTransport!.rv!.dmi = { idle: 7, addressBits: 7, extraIdle: 0 };
    selectScopePeriod(period);
    for (let offset = 0; offset < 4; offset++)
      assert.equal(addScopeChannel('0x' + (tickWord.addr + offset).toString(16), offset % 2 ? 'i8' : 'u8'), null);
    togglePeriodicStream(true, period, false);
    assert.equal(sent.length, 1);
    const payload = Buffer.from(sent[0]!.payload);
    assert.equal(payload[0], 1);
    assert.equal(payload.readUInt32LE(3), period);
    assert.equal(payload.readUInt16LE(11), frame);
    assert.equal(payload.readUInt32LE(23), 4);
  });
}

test('Ethernet sends adjacent RAM words as one 50 kHz span, preserving channel order', t => {
  const { client, sent } = liveScope(t, 20e6);
  enableDualSampler(client.getSession()!, true);
  for (const address of ['0x204d1c', '0x204d14', '0x204d10', '0x204d18'])
    assert.equal(addScopeChannel(address, 'u32'), null);
  selectScopePeriod(20);
  const plan = currentScopePlan();
  assert.deepEqual(plan.regions, [{ addr: 0x204d10, bytes: 16 }]);
  assert.deepEqual(plan.layout.offsets, [12, 4, 0, 8]);
  assert.equal(useUiStore.getState().errorBanner, null);
  togglePeriodicStream(true, 20, false);
  const body = Buffer.from(sent[0]!.payload);
  assert.equal(body[0], 1);
  assert.equal(body.readUInt32LE(3), 20);
  assert.equal(body.readUInt32LE(7), 0);
  assert.equal(body.readBigUInt64LE(15), 0x204d10n);
  assert.equal(body.readUInt32LE(23), 16);
});

test('Ethernet keeps the selected rate and blocks an over-budget scattered set', t => {
  const { client, sent } = liveScope(t, 20e6);
  enableDualSampler(client.getSession()!, true);
  selectScopePeriod(20);
  for (const address of ['0x204d10', '0x204d18', '0x204d20', '0x204d28'])
    assert.equal(addScopeChannel(address, 'u32'), null);
  assert.equal(useUiStore.getState().samplePeriod, 20);
  assert.match(scopeRateWarning(currentScopePlan().rates, 20, 'zh-CN')!, /降低采样频率至 25 kHz/);
  assert.match(scopeRateWarning(currentScopePlan().rates, 20, 'en-US')!, /25 kHz/);
  togglePeriodicStream(true, 20, false);
  assert.equal(sent.length, 0);
  assert.match(useUiStore.getState().errorBanner!, /降低采样频率至 25 kHz/);
  selectScopePeriod(40);
  togglePeriodicStream(true, 40, false);
  const body = Buffer.from(sent[0]!.payload);
  assert.equal(body[0], 4);
  assert.equal(body.readUInt32LE(3), 40);
});

test('full OB frames survive sequence rollover, short ring wrap and partial final frames', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { client, sent } = liveScope(t, 10e6, 4);
  assert.equal(addScopeChannel('0x204d14', 'u32'), null);
  togglePeriodicStream(true, 10, false);
  const id = telemetryBus.streamWatches[0]!.id;
  for (let i = 0; i < 16; i++)
    client.receive(samples(sent[0]!, (65530 + i) & 65535, i * 480, i === 15 ? 7 : 480));
  const ring = telemetryBus.waveformRing;
  const view = ring.history.window();
  assert.equal(view.length, 7207);
  assert.equal(ring.getCaptureCount(), view.length);
  assert.equal(telemetryBus.sampleMetrics.gaps, 0);
  for (let i = 0; i < view.length; i++) {
    assert.equal(view.at(i).values[id], i);
    assert.equal(view.timeAt(i), 1000 + i / 100);
  }
});

test('Adding a word warns immediately, retains the rate and watches, and blocks an over-budget start', t => {
  const { sent, client } = liveScope(t);
  selectScopePeriod(8);
  assert.equal(addScopeChannel('0x204d14', 'u32'), null);
  assert.equal(addScopeChannel('0x204d16', 'u16'), null);
  assert.equal(useUiStore.getState().errorBanner, null, 'two aliases still use one word');
  assert.equal(addScopeChannel('0x204d18', 'u32'), null);
  assert.equal(useUiStore.getState().samplePeriod, 8);
  assert.match(scopeRateWarning(currentScopePlan().rates, 8, 'zh-CN')!, /降低采样频率至 2 kHz/);
  assert.equal(useUiStore.getState().errorBanner, null, 'scope panel already shows the warning inline');
  assert.equal(useDebugStore.getState().snapshot.watchVariables.length, 3);
  assert.deepEqual(currentScopePlan().regions, [{ addr: tickWord.addr, bytes: 8 }]);
  telemetryBus.waveformRing.push(0, 1, { old: 7 });
  togglePeriodicStream(true, 8, false);
  assert.equal(sent.length, 0);
  assert.match(useUiStore.getState().errorBanner!, /降低采样频率/);
  assert.equal(client.getActiveStreamTag(), null);
  assert.equal(telemetryBus.waveformRing.getCaptureCount(), 1);
  const id = useDebugStore.getState().snapshot.watchVariables[2]!.id;
  toggleWatchPlot(id);
  assert.equal(useUiStore.getState().errorBanner, null);
  toggleLiveRunningWatch();
  assert.match(useUiStore.getState().errorBanner!, /降低采样频率/, 'live watch shares the stream');
  removeWatch(id);
  assert.equal(useUiStore.getState().errorBanner, null);
  changeWatchType(useDebugStore.getState().snapshot.watchVariables[0]!.id, 'f64');
  assert.match(useUiStore.getState().errorBanner!, /降低采样频率/);
  selectScopePeriod(1000);
  assert.equal(useUiStore.getState().errorBanner, null);
  togglePeriodicStream(true, 1000, false);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.opcode, ProbeXRiscvOp.PERIODIC_REGION_DUMP);
  assert.equal(Buffer.from(sent[0]!.payload).readUInt32LE(3), 1000);
  assert.equal(Buffer.from(sent[0]!.payload).readUInt32LE(23), 8);
});

test('Ethernet 0.5.0 requires a faster single-word preset, while a second word permits native 100 Hz', t => {
  const { sent } = liveScope(t);
  useI18nStore.setState({ locale: 'en-US' });
  assert.equal(addScopeChannel('0x204d14', 'u32'), null);
  for (const period of [1000, 10_000]) {
    togglePeriodicStream(true, period, false);
    assert.match(useUiStore.getState().errorBanner!, /Select 2 kHz/);
    assert.equal(sent.length, 0);
  }
  assert.equal(useUiStore.getState().samplePeriod, 1000);
  assert.equal(addScopeChannel('0x204d2c', 'u32'), null);
  assert.equal(useUiStore.getState().errorBanner, null);
  assert.match(scopeRateWarning(currentScopePlan().rates, 8, 'en-US')!, /Lower the sample rate/);
  selectScopePeriod(10_000);
  togglePeriodicStream(true, 10_000, false);
  assert.equal(sent[0]!.payload[0], 2);
  assert.equal(Buffer.from(sent[0]!.payload).readUInt32LE(3), 10_000);
});

for (const period of [10000, 2000, 1000, 500, 8]) {
  test(`Ethernet 0.5.1 sends ${1e6 / period} Hz directly for a single word at 10 MHz`, t => {
    const { client, sent } = liveScope(t);
    enableDualSampler(client.getSession()!);
    selectScopePeriod(period);
    for (const [offset, type] of [[0, 'u8'], [3, 'i8'], [2, 'u8'], [1, 'i8']] as const) {
      assert.equal(addScopeChannel('0x' + (tickWord.addr + offset).toString(16), type), null);
      const plan = currentScopePlan();
      assert.equal(plan.rates.fixedPeriods?.includes(period), period <= 500);
      assert.equal(scopeRateWarning(plan.rates, period, 'zh-CN'), null);
      assert.deepEqual(plan.regions, [tickWord]);
    }
    togglePeriodicStream(true, useUiStore.getState().samplePeriod, false);
    assert.equal(sent.length, 1);
    const payload = Buffer.from(sent[0]!.payload);
    assert.equal(sent[0]!.opcode, ProbeXRiscvOp.PERIODIC_REGION_DUMP);
    assert.equal(payload[0], 1);
    assert.equal(payload.readUInt32LE(3), period);
    assert.equal(payload.readUInt32LE(7), 0);
    assert.equal(payload.readBigUInt64LE(15), BigInt(tickWord.addr));
    assert.equal(payload.readUInt32LE(23), 4);
    assert.equal(payload[27], 4);
  });
}

test('display edits during 125 kHz capture keep the wire plan, raw history and project identity', async t => {
  const { buildCurrentWorkspaceProfile } = await import('../src/controllers/workspaceIoController');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { client, sent } = liveScope(t);
  selectScopePeriod(8);
  assert.equal(addScopeChannel('0x204d14', 'u32'), null);
  togglePeriodicStream(true, 8, false);
  const { waveformRing: ring, streamWatches } = telemetryBus;
  const watch = streamWatches[0]!;
  client.receive(samples(sent[0]!, 0, 0, 32));
  const display = { alias: 'Input', unit: 'mV', yMin: 0, yMax: 2 };
  setChannelDisplay(watch.id, display);
  client.receive(samples(sent[0]!, 1, 32, 64));
  t.mock.timers.tick(240);
  assert.equal(sent.length, 1);
  assert.deepEqual(currentScopePlan().regions, [tickWord]);
  assert.equal(ring.getCaptureCount(), 96);
  const history = ring.history.window();
  assert.equal(history.length, 96);
  for (let i = 0; i < history.length; i++) assert.equal(history.at(i).values[watch.id], i);
  const saved = buildCurrentWorkspaceProfile().watchVariables[0]!;
  assert.equal(saved.name, watch.name);
  assert.equal(saved.address, watch.address);
  assert.deepEqual({ alias: saved.alias, unit: saved.unit, yMin: saved.yMin, yMax: saved.yMax }, display);
});

test('Single word at a slower JTAG clock keeps the user-selected 1 kHz on the wire', t => {
  const { sent } = liveScope(t, 4_000_000);
  assert.equal(addScopeChannel('0x204d14', 'u32'), null);
  togglePeriodicStream(true, 1000, false);
  assert.equal(sent.length, 1);
  assert.equal(Buffer.from(sent[0]!.payload).readUInt32LE(3), 1000);
});

test('Live Watch and scope decode two bytes from one read, even with only one channel plotted', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { client, sent } = liveScope(t);
  selectScopePeriod(8);
  addEvaluatedWatch('flag', tickWord.addr + 3, 'i8');
  addEvaluatedWatch('count', tickWord.addr + 1, 'u8');
  const [flag, count] = useDebugStore.getState().snapshot.watchVariables;
  toggleWatchPlot(count!.id);
  toggleLiveRunningWatch();
  assert.deepEqual(watchedSpans(true), [{ address: tickWord.addr, length: 4 }]);
  assert.deepEqual(currentScopePlan().layout.offsets, [3, 1]);
  togglePeriodicStream(true, 8, false);
  const request = sent[0]!;
  assert.equal(request.payload[0], 1);
  assert.equal(Buffer.from(request.payload).readUInt32LE(23), 4);
  const frame = samples(request, 0, 0, 1);
  frame.payload.set([11, 255, 33, 128], 28);
  telemetryBus.lastLivePublish = -Infinity;
  client.receive(frame);
  t.mock.timers.tick(240);
  assert.deepEqual(useDebugStore.getState().snapshot.watchVariables.map(w => w.value), [-128, 255]);
  assert.equal(telemetryBus.waveformRing.getValueAt(0, flag!.id), -128);
  assert.equal(telemetryBus.waveformRing.getValueAt(0, count!.id), 255);
  assert.equal(sent.length, 1);

  useSessionStore.setState({ probexSession: client.getSession() });
  addEvaluatedWatch('next', tickWord.addr + 4, 'u8');
  assert.match(useUiStore.getState().errorBanner!, /下次采集.*降低采样频率/);
  selectScopePeriod(500);
  assert.equal(useUiStore.getState().samplePeriod, 8);
  assert.equal(telemetryBus.streamLayout.bytes, 4);
  assert.equal(sent.length, 1);
});

test('Four mixed byte channels use one aligned word on the wire and unpack in channel order', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { client, sent } = liveScope(t);
  selectScopePeriod(8);
  for (const [offset, type] of [[3, 'i8'], [0, 'u8'], [2, 'u8'], [1, 'i8']] as const) {
    assert.equal(addScopeChannel('0x' + (tickWord.addr + offset).toString(16), type), null);
    const plan = currentScopePlan();
    assert.deepEqual(plan.regions, [tickWord]);
    assert.ok(plan.rates.periods.includes(8));
    assert.equal(useUiStore.getState().errorBanner, null);
  }
  togglePeriodicStream(true, 8, false);
  assert.equal(sent.length, 1);
  const request = sent[0]!;
  const body = Buffer.from(request.payload);
  assert.equal(body[0], 1);
  assert.equal(body.readUInt32LE(3), 8);
  assert.equal(body.readBigUInt64LE(15), BigInt(tickWord.addr));
  assert.equal(body.readUInt32LE(23), 4);
  assert.equal(body[27], 4);
  const frame = samples(request, 0, 0, 2);
  frame.payload.set([255, 128, 254, 255], 28);
  frame.payload.set([1, 127, 200, 129], 40);
  client.receive(frame);
  t.mock.timers.tick(240);
  const { streamWatches, waveformRing } = telemetryBus;
  assert.equal(waveformRing.getCaptureCount(), 2);
  assert.deepEqual(streamWatches.map(w => waveformRing.getValueAt(0, w.id)), [-1, 255, 254, -128]);
  assert.deepEqual(streamWatches.map(w => waveformRing.getValueAt(1, w.id)), [-127, 1, 200, 127]);
});

test('A byte across the boundary costs a second word and an advisory never changes the requested rate', t => {
  const { sent } = liveScope(t);
  selectScopePeriod(8);
  assert.equal(addScopeChannel('0x204d17', 'i8'), null);
  assert.equal(addScopeChannel('0x204d18', 'u8'), null);
  const { rates, regions } = currentScopePlan();
  assert.deepEqual(regions, [{ addr: tickWord.addr, bytes: 8 }]);
  assert.equal(rates.recommendedUs, 500);
  assert.ok(!rates.periods.includes(8));
  assert.ok(rates.periods.includes(200));
  assert.match(scopeRateWarning(rates, 200, 'zh-CN')!, /可能迟到/);
  assert.match(scopeRateWarning(rates, 250, 'zh-CN')!, /可能迟到/);
  assert.equal(scopeRateWarning(rates, 500, 'zh-CN'), null);
  selectScopePeriod(200);
  togglePeriodicStream(true, 200, false);
  assert.equal(Buffer.from(sent[0]!.payload).readUInt32LE(3), 200);
});

function replaceGlobal(t: TestContext, key: string, value: unknown) {
  const original = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { configurable: true, value });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, key, original);
    else Reflect.deleteProperty(globalThis, key);
  });
}

function mockProbe(t: TestContext, serial = 'PX-A') {
  const original = useSessionStore.getState();
  const debug = useDebugStore.getState();
  const ui = useUiStore.getState();
  const bus = { ...telemetryBus };
  const opened: string[] = [];
  t.after(() => {
    Object.assign(telemetryBus, bus);
    useSessionStore.setState(original);
    useDebugStore.setState(debug);
    useUiStore.setState(ui);
  });
  useSessionStore.setState({
    selectedChipId: 'stm32f103zet6', selectedProbeSerial: serial, probexSession: null,
    autoReconnect: false, probe: { ...original.probe, hostEnvironment: 'tauri', status: 'disconnected' },
  });
  t.mock.method(ProbeXSessionClient.prototype, 'connectAndDiscover', async function(this: ProbeXSessionClient) {
    const transport = Reflect.get(this, 'transport');
    opened.push(transport.preferredSerialNumber);
    const session = {
      link: this.getLinkKind(), firmware: { profileName: 'Mock ProbeX' }, tunnels: [],
      transports: [{ kind: Link.ArmSwd, available: true, supportedFrequenciesHz: [1_000_000] }],
      activeTransport: null,
    };
    Reflect.set(this, 'session', session);
    Reflect.get(this, 'callbacks').onSessionUpdate(session);
    return session;
  });
  t.mock.method(ProbeXTauriUsbTransport.prototype, 'isOpen', () => true);
  return opened;
}

test('reset attach holds the original profile through the nRST release reply even on failure', async t => {
  mockProbe(t);
  replaceGlobal(t, 'window', { setTimeout: () => 0 });
  await connectProbeX('tauri-usb', 'probe');
  const client = telemetryBus.probexClient!;
  const pins: number[] = [];
  const replies: (() => void)[] = [];
  t.mock.method(ProbeXTauriUsbTransport.prototype, 'sendFrame', async (bytes: Uint8Array) => {
    const frame = decodeProbeXFrame(bytes)!;
    assert.equal(frame.opcode, ProbeXArmOp.NRESET);
    pins.push(frame.payload[0]!);
    replies.push(() => Reflect.get(client, 'handleIncomingBytes').call(client, encodeProbeXFrame({
      ...frame, flags: ProbeXFlags.RESP, payload: Uint8Array.of(Number(frame.payload[0] === 1)),
    })));
  });
  t.mock.method(client, 'attachTransport', async () => { throw Error('SWD attach failed'); });
  connectUnderReset(Link.ArmSwd, 1_000_000);
  await tick();
  assert.deepEqual(pins, [1]);
  for (const expected of [[1], [1, 2]]) {
    assert.equal(probeEntryBusy.getState(), true);
    assert.equal(useSessionStore.getState().probe.status, 'connecting');
    useSessionStore.getState().setSelectedChipId('hpm5100evk');
    await selectProbeSerial('PX-B');
    await disconnectProbeX();
    connectUnderReset(Link.ArmSwd, 1_000_000);
    assert.equal(client.targetId, 'stm32f103zet6');
    assert.equal(useSessionStore.getState().selectedProbeSerial, 'PX-A');
    assert.deepEqual(pins, expected);
    replies.shift()!();
    await tick();
  }
  assert.deepEqual(pins, [1, 2]);
  assert.equal(useSessionStore.getState().probe.errorMessage, 'SWD attach failed');
  assert.equal(telemetryBus.controlPending, 0);
  assert.equal(probeEntryBusy.getState(), false);
  useSessionStore.getState().setSelectedChipId('hpm5100evk');
  assert.equal(client.targetId, 'hpm5100evk');
});

test('probe switch excludes attach and download until close completes', async t => {
  const opened = mockProbe(t);
  await connectProbeX('tauri-usb', 'probe');
  let finish!: () => void;
  const closing = new Promise<void>(resolve => { finish = resolve; });
  t.mock.method(telemetryBus.probexClient!, 'close', () => closing);
  const change = selectProbeSerial('PX-B');
  assert.equal(probeEntryBusy.getState(), true);
  await connectProbeX('tauri-usb', 'download');
  await connectProbeX('tauri-usb');
  assert.deepEqual(opened, ['PX-A']);
  finish();
  await change;
  assert.equal(probeEntryBusy.getState(), false);
  await connectProbeX('tauri-usb', 'probe');
  assert.deepEqual(opened, ['PX-A', 'PX-B']);
});

test('WebUSB chooser can replace an idle session', async t => {
  mockProbe(t);
  const picked = { vendorId: PROBEX_USB_VID, productId: PROBEX_USB_PID, serialNumber: 'PX-B' };
  replaceGlobal(t, 'window', {});
  replaceGlobal(t, 'navigator', { usb: { requestDevice: async () => picked, getDevices: async () => [picked] } });
  await connectProbeX('webusb', 'probe');
  const close = t.mock.method(telemetryBus.probexClient!, 'close', async () => {});
  requestWebUsbProbe();
  await tick();
  assert.equal(close.mock.callCount(), 1);
  assert.equal(useSessionStore.getState().selectedProbeSerial, 'PX-B');
  assert.equal(useSessionStore.getState().probexSession, null);
});

test('LAN registration requires an idle response and selection never sends background HELLO', async t => {
  const endpoint = 'tcp://192.0.2.10:7799#manual';
  mockProbe(t, endpoint);
  const discover = t.mock.method(ProbeXSessionClient.prototype, 'discoverTransportsOnly', async () => []);
  let busy = true;
  replaceGlobal(t, 'window', { __TAURI_INTERNALS__: { invoke: async (command: string, args: { input: string }) => {
    assert.equal(command, 'probex_tcp_register_endpoint');
    if (args.input === 'bad') throw Error('not a probe');
    return { endpoint, busy, address: '192.0.2.10:7799', product: 'ProbeX TCP' };
  } } });
  await assert.rejects(registerTcpEndpoint('bad'), /not a probe/);
  assert.equal(await registerTcpEndpoint('192.0.2.10'), undefined);
  assert.deepEqual(mergeLanProbes([]), []);
  busy = false;
  const cancel = new AbortController();
  const pending = registerTcpEndpoint('192.0.2.10', cancel.signal);
  cancel.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.deepEqual(mergeLanProbes([]), []);
  const probe = await registerTcpEndpoint('192.0.2.10');
  assert.ok(probe);
  assert.equal(probe.networkAddress, '192.0.2.10:7799');
  const list = mergeLanProbes([probe]);
  assert.equal(list.length, 1);
  useSessionStore.getState().setDiscoveredProbes(list);
  ensureProbeTransports(endpoint);
  await tick();
  assert.equal(discover.mock.callCount(), 0);
});

test('LAN reconnect waits for an idle matching endpoint, then only reopens the probe', async t => {
  const endpoint = 'tcp://192.0.2.10:7799#manual';
  const opened = mockProbe(t, endpoint);
  const timers: (() => void)[] = [];
  const checks = ['offline', 'busy', 'other', 'idle', 'idle'];
  replaceGlobal(t, 'window', {
    setTimeout(fn: () => void) { timers.push(fn); return 1; }, clearTimeout() {},
    __TAURI_INTERNALS__: { invoke: async (command: string, args: { endpoint: string }) => {
      if (command === 'probex_v2_list_devices') return [];
      assert.equal(command, 'probex_tcp_check_endpoint');
      assert.equal(args.endpoint, endpoint);
      const next = checks.shift();
      if (next === 'offline') throw Error('offline');
      return { endpoint: next === 'other' ? 'other' : endpoint, busy: next === 'busy' };
    } },
  });
  useSessionStore.setState({ autoReconnect: true });
  await connectProbeX('tauri-usb', 'probe');
  const discover = ProbeXSessionClient.prototype.connectAndDiscover;
  let refused = false;
  t.mock.method(ProbeXSessionClient.prototype, 'connectAndDiscover', async function(this: ProbeXSessionClient) {
    if (!refused) {
      refused = true;
      throw Error('listener still closing the previous connection');
    }
    return discover.call(this);
  });
  t.mock.method(ProbeXSessionClient.prototype, 'close', async () => {});
  const client = telemetryBus.probexClient!;
  const callbacks: ProbeXClientCallbacks = Reflect.get(client, 'callbacks');
  callbacks.onSessionUpdate({ ...client.getSession()!, activeTransport: {
    kind: Link.ArmSwd, arch: 'ARM_CORTEX_M', clockHz: 1_000_000, name: 'SWD', generation: 1, idcodeOrDpidr: 1,
  } });
  callbacks.onSessionUpdate(null);
  callbacks.onDisconnected('link lost');
  await tick();
  for (let i = 0; i < 5; i++) {
    assert.equal(timers.length, 1);
    assert.deepEqual(opened, [endpoint]);
    timers.shift()!();
    await tick();
  }
  assert.deepEqual(opened, [endpoint, endpoint]);
  assert.deepEqual(checks, []);
  assert.equal(useSessionStore.getState().probexSession?.activeTransport, null);
  assert.equal(timers.length, 0);
});

test('RISC-V stop includes in-flight frames, checks the 64-bit receipt and preserves raw bytes on mismatch', async t => {
  const saved = { streamWatches: telemetryBus.streamWatches, streamLayout: telemetryBus.streamLayout,
    sampleMetrics: telemetryBus.sampleMetrics, waveformRing: telemetryBus.waveformRing };
  t.after(() => {
    telemetryBus.scopeRecording?.dispose();
    Object.assign(telemetryBus, saved);
  });
  telemetryBus.streamWatches = [{ name: 'tick', id: 't', address: tickWord.addr, type: 'u32',
    value: 0, prevValue: 0, color: '', plotEnabled: true }];
  telemetryBus.streamLayout = scopeLayout(telemetryBus.streamWatches);
  for (const count of [5n, 0x100000005n]) {
    const { client, sent, errors } = scopeProbe();
    telemetryBus.waveformRing = new WaveformRingBuffer(64);
    telemetryBus.sampleMetrics = { seq: undefined, gaps: 0, late: 0 };
    await client.startPeriodicSampling([tickWord], 500, 16, true);
    client.receive(samples(sent[0]!, 0, 0, 3));
    const stop = client.stopPeriodicSampling();
    await tick();
    client.receive(samples(sent[0]!, 1, 3, 2));
    const ack = Buffer.alloc(8);
    ack.writeBigUInt64LE(count);
    client.receive({ ...sent[1]!, flags: ProbeXFlags.RESP, payload: ack });
    if (count === 5n) await stop;
    else await assert.rejects(stop, /stop count/);
    assert.equal(errors.length, count === 5n ? 0 : 1);
    const recording = telemetryBus.sampleMetrics.recording!;
    assert.equal(recording.count, 5);
    assert.match(await (await recording.csv()).text(), /,4,4,0,4,1,480960000,480000000,0,0,0x04000000\n$/);
    clearTimeout(telemetryBus.sampleMetrics.syncTimer);
  }
});

// A null RATES response leaves the request pending so tests can control delivery.
function swoProbe(fault = '', kind = Link.ArmSwd, baud = 2_000_000, max = baud,
  rates?: (Uint8Array | ProbeXStatus | null)[], registers?: Map<number, number>) {
  const commands: number[] = [];
  const controller = new AbortController();
  const sent: ProbeXFrame[] = [];
  class Session extends ProbeXSessionClient {
    attach() {
      this.session = {
        streaming: false, link: 'webusb',
        activeTransport: { kind, clockHz: 1000000, arch: 'ARM_CORTEX_M', idcodeOrDpidr: 1 },
      } as ProbeXDiscoveredSession;
    }
    receive(frame: ProbeXFrame) {
      const raw = encodeProbeXFrame(frame);
      // The encoder masks off reserved bits. Inject them on the wire.
      if ((fault === 'start-flags' && frame.payload[1] === 1) ||
          (fault === 'release-flags' && frame.payload[1] === 5) ||
          (fault === 'legacy-flags' && frame.aux === ProbeXStatus.UNSUPPORTED_OPCODE))
        raw[1] = frame.flags | 0x80;
      this.handleIncomingBytes(raw);
    }
  }
  let frozen = false;
  const client: Session = new Session({
    label: 'SWO', linkKind: 'webusb', isOpen: () => true, async open() {}, async close() {},
    async sendFrame(bytes) {
      const req = decodeProbeXFrame(bytes)!;
      sent.push(req);
      if (req.tunnelId === 0 && req.opcode === 0x23) {
        client.receive({ ...req, flags: ProbeXFlags.RESP, aux: 0, payload: new Uint8Array() });
        return;
      }
      assert.equal(req.tunnelId, 3);
      if (registers && (req.opcode === ProbeXArmOp.MEM_READ || req.opcode === ProbeXArmOp.MEM_WRITE)) {
        const view = new DataView(req.payload.buffer, req.payload.byteOffset);
        const address = view.getUint32(4, true);
        assert.equal(view.getUint16(8, true), 1);
        assert.equal(req.payload[10], 0, 'STM32F103ZE must use AP0');
        assert.ok(registers.has(address), 'unexpected register 0x' + address.toString(16));
        const write = req.opcode === ProbeXArmOp.MEM_WRITE;
        const payload = Buffer.alloc(write ? 0 : 4);
        if (write) registers.set(address, view.getUint32(12, true));
        else payload.writeUInt32LE(registers.get(address)!);
        client.receive({ ...req, flags: ProbeXFlags.RESP, aux: 0, payload });
        return;
      }
      assert.equal(req.opcode, 0x11);
      const [op] = req.payload;
      commands.push(op!);
      if (op === 6) {
        assert.deepEqual([...req.payload], [6, 0, 0, 0, 0]);
        const reply = rates?.shift();
        assert.notEqual(reply, undefined, 'unexpected SWO RATES');
        if (reply == null) return;
        if (typeof reply === 'number')
          client.receive({ ...req, flags: ProbeXFlags.RESP_ERROR, aux: reply, payload: new Uint8Array() });
        else client.receive({ ...req, flags: ProbeXFlags.RESP, aux: 0, payload: reply });
        return;
      }
      const arg = new DataView(req.payload.buffer, req.payload.byteOffset).getUint32(1, true);
      assert.equal(arg, op === 0 ? 0 : op === 1 ? baud : 42);
      if ((op === 1 && fault === 'start-lost') || (op === 5 && fault === 'release-lost'))
        throw Error('SWO response lost');
      const status = fault === 'legacy' || fault === 'legacy-flags' ? ProbeXStatus.UNSUPPORTED_OPCODE :
        fault === 'busy' ? ProbeXStatus.BUSY :
        fault === 'conflict' && op === 1 ? ProbeXStatus.RESOURCE_CONFLICT :
        fault === 'discrete' && op === 1 ? ProbeXStatus.INVALID_ARGUMENT : ProbeXStatus.OK;
      if (op === 4) frozen = true;
      const read = op === 2;
      const payload = new Uint8Array(read ? 25 : 24);
      payload.set([1, op!, read && fault === 'gap' ? 1 : 0, op === 0 || op === 5 ? 0 : frozen ? 2 : 1]);
      if (op === 0 && rates) {
        payload[2] = 0x80;
        if (fault === 'receiver-busy') payload[3] = 1;
      }
      const view = new DataView(payload.buffer);
      [read && fault === 'stale' ? 43 : 42, op === 0 ? max : baud, frozen ? 1 : 0, op === 4 ? 1 : 0, 8192]
        .forEach((v, i) => view.setUint32(4 + i * 4, v, true));
      if (read) {
        payload[24] = frozen ? 65 : 1;
        controller.abort();
      }
      if (op === 1 && fault === 'zero-id') view.setUint32(4, 0, true);
      if (op === 5 && fault === 'bad-release') payload[3] = 2;
      const flags = status ? ProbeXFlags.RESP_ERROR : ProbeXFlags.RESP;
      client.receive({ ...req, flags: op === 1 && fault === 'more' ? flags | ProbeXFlags.MORE : flags,
        aux: status, payload: status ? new Uint8Array() : payload });
    },
  }, {
    targetChipId: () => 'stm32f103zet6', onPeriodicBatch() {}, onSessionUpdate() {}, onWireLog() {}, onDisconnected() {}, onMetricsDelta() {},
  });
  client.attach();
  return { client, commands, sent, signal: controller.signal, start: () => client.recordSwo(baud, 1000, controller.signal) };
}

const ITM_TER = 0xe0000e00, ITM_TCR = 0xe0000e80;

function swoTargetProbe(fault = '') {
  const registers = new Map([
    [0xe000ed00, 0x411fc231], [0xe0042000, 0x10016414], [0x1ffff7e0, 512],
    [0x1ffff7e8, 1], [0x1ffff7ec, 2], [0x1ffff7f0, 3], [0xe000edf0, 0], [0x40021004, 0],
    [0xe000edfc, 1 << 24], [0xe0042004, 0], [0xe0040fc8, 0x800], [0xe0000fb4, 0],
    [0xe0040010, 0], [0xe00400f0, 1], [0xe0040304, 0x102], [ITM_TER, 0], [ITM_TCR, 0],
  ]);
  const probe = swoProbe(fault, Link.ArmSwd, 2_000_000, 8_000_000, undefined, registers);
  // Keep SWO commands and target writes in wire order, ignoring register reads.
  const actions = () => probe.sent.filter(req => req.opcode !== ProbeXArmOp.MEM_READ).map(req => {
    if (req.opcode === ProbeXArmOp.SWO) return req.payload[0];
    if (req.opcode !== ProbeXArmOp.MEM_WRITE) return req.opcode;
    const view = new DataView(req.payload.buffer, req.payload.byteOffset);
    return [view.getUint32(4, true), view.getUint32(12, true)];
  });
  const preview = (signal?: AbortSignal) => probe.client.previewSwoTarget(2_000_000, 72_000_000, signal);
  return { ...probe, registers, actions, preview };
}

test('SWO preview is read-only and only the latest original approval on the same link is valid', async t => {
  mockSwoPlanner(t);
  for (const change of ['superseded', 'copy', 'baud', 'link', 'uid']) {
    const { client, registers, actions, preview, signal } = swoTargetProbe();
    const approved = await preview();
    assert.equal(approved.plan.baud.divisor, 36);
    assert.deepEqual(actions(), [0]);
    if (change === 'superseded') await preview();
    if (change === 'link') client.attach();
    if (change === 'uid') registers.set(0x1ffff7e8, 42);
    const baud = change === 'baud' ? 1_000_000 : 2_000_000;
    const consent = change === 'copy' ? structuredClone(approved) : approved;
    await assert.rejects(client.recordSwo(baud, 1000, signal, undefined, consent), /SWO|preview/i);
    assert.ok(actions().every(action => action === 0), change);
    assert.equal(client.getSession()?.streaming, false);
  }
});

test('SWO cancellation revokes only its own preview, including delayed file picker replies', async t => {
  mockSwoPlanner(t);
  const { client, actions, preview, signal } = swoTargetProbe();
  const cancelled = new AbortController();
  const first = await preview(cancelled.signal);
  cancelled.abort();
  await assert.rejects(client.recordSwo(2_000_000, 0, signal, undefined, first), /preview expired/i);
  assert.deepEqual(actions(), [0]);

  const delayed = new AbortController();
  const old = await preview(delayed.signal);
  const latest = await preview();
  delayed.abort();
  await assert.rejects(client.recordSwo(2_000_000, 0, signal, undefined, old), /preview expired/i);
  assert.deepEqual(actions(), [0, 0, 0]);
  const result = await client.recordSwo(2_000_000, 0, signal, undefined, latest);
  assert.equal(result.targetRestored, true);
});

test('SWO rejection before START consumes the matching approval', async t => {
  mockSwoPlanner(t);
  const { client, actions, preview, signal } = swoTargetProbe();
  const approved = await preview();
  for (const baud of [1_000_000, 2_000_000])
    await assert.rejects(client.recordSwo(baud, 0, signal, undefined, approved), /preview expired/i);
  assert.deepEqual(actions(), [0]);
});

test('SWO approved capture excludes other writers and consumes approval once', async t => {
  mockSwoPlanner(t);
  const { client, registers, actions, preview, signal, sent } = swoTargetProbe();
  const approved = await preview();
  const trace = await client.recordSwo(2_000_000, 0, signal, async (_, total) => {
    if (total !== 1) return;
    assert.equal(registers.get(ITM_TER), 1);
    assert.equal(registers.get(ITM_TCR), 0x10001);
    const count = sent.length;
    assert.equal(client.configuringSwoTarget, true);
    await assert.rejects(client.writeMemory(ITM_TER, new Uint8Array(4)), /SWO/i);
    await assert.rejects(client.writePeripheralRegister(ITM_TER, new Uint8Array(4)), /SWO/i);
    await assert.rejects(client.writeCoreRegister('PC', 0), /SWO/i);
    await assert.rejects(client.thumbRegisterBatch([], [[0, 0]]), /SWO/i);
    await assert.rejects(client.armRegisterBatch([{ Write: [0, 0] }]), /SWO/i);
    await assert.rejects(client.armNativePoint({ Remove: { point_id: 0 } }), /SWO/i);
    await assert.rejects(client.thumbStore(0, 0, new Uint8Array(4)), /SWO/i);
    await assert.rejects(client.clearCortexDebugPoints(), /SWO/i);
    await assert.rejects(client.installBreakpoint(0x08000000), /SWO/i);
    await assert.rejects(client.installWatchpoint(0x20000000, 4, 'write'), /SWO/i);
    await assert.rejects(client.connectUnderReset(Link.ArmSwd, 1_000_000), /SWO/i);
    await assert.rejects(client.programming(true), /SWO/i);
    assert.equal(sent.length, count);
  }, approved);
  assert.equal(trace.targetRestored, true);
  assert.equal(client.configuringSwoTarget, false);
  assert.deepEqual([...trace.data], [1, 65]);
  const completed = actions();
  await assert.rejects(client.recordSwo(2_000_000, 1000, new AbortController().signal, undefined, approved), /SWO|preview/i);
  assert.deepEqual(actions(), completed);
});

test('Closing a configured SWO capture restores ITM before STOP, drain, RELEASE and SWD detach', async t => {
  mockSwoPlanner(t);
  const { client, registers, actions, preview } = swoTargetProbe();
  const before = new Map(registers);
  const approved = await preview();
  let closing: Promise<void> | undefined;
  const trace = await client.recordSwo(2_000_000, 0, new AbortController().signal, () => {
    closing ??= client.close();
  }, approved);
  await closing;
  assert.deepEqual(actions(), [
    0, 0, 1, [ITM_TER, 1], [ITM_TCR, 0x10001], 2, [ITM_TER, 0], [ITM_TCR, 0], 4, 2, 5, 0x23,
  ]);
  assert.deepEqual(registers, before);
  assert.equal(trace.targetRestored, true);
  assert.equal(client.getSession(), null);
});

test('SWO START refusal consumes approval without any target writes', async t => {
  mockSwoPlanner(t);
  const { client, actions, preview, signal } = swoTargetProbe('conflict');
  const approved = await preview();
  const start = () => client.recordSwo(2_000_000, 1000, signal, undefined, approved);
  await assert.rejects(start(), /RESOURCE_CONFLICT/);
  await assert.rejects(start(), /SWO|preview/i);
  assert.deepEqual(actions(), [0, 0, 1]);
  assert.ok(!client.getSession()?.reconnectRequired);
});

test('SWO releases the receiver but never restores an old snapshot to a different MCU', async t => {
  mockSwoPlanner(t);
  const { client, registers, actions, preview, signal } = swoTargetProbe();
  const approved = await preview();
  await assert.rejects(client.recordSwo(2_000_000, 0, signal, () => {
    registers.set(0x1ffff7e8, 42);
  }, approved), /target restore failed.*identity changed/i);
  // A changed UID is detected before STOP. Only release the owned receiver.
  assert.deepEqual(actions(), [0, 0, 1, [ITM_TER, 1], [ITM_TCR, 0x10001], 2, 5]);
  assert.equal(client.getSession()?.reconnectRequired, true);
  await assert.rejects(preview(), /reconnect/);
});

test('SWO stop keeps the last ITM byte and releases the probe', async t => {
  mockSwoPlanner(t);
  const { commands, client, start } = swoProbe();
  const pending = start();
  assert.equal(client.getSession()?.streaming, true);
  await assert.rejects(start(), /idle SWD/);
  const trace = await pending;
  assert.deepEqual([...trace.data], [1, 65]);
  assert.deepEqual(commands, [0, 1, 2, 4, 2, 5]);
  assert.equal(client.getSession()?.streaming, false);
});

test('SWO rejects JTAG without I/O, preserves BUSY and never starts on legacy firmware', async t => {
  mockSwoPlanner(t);
  for (const fault of ['legacy', 'busy', 'jtag']) {
    const { commands, client, start } = swoProbe(fault, fault === 'jtag' ? Link.ArmJtag : Link.ArmSwd);
    await assert.rejects(start(), fault === 'legacy' ? /不支持 SWO/ : fault === 'busy' ? /BUSY/ : /idle SWD/);
    assert.deepEqual(commands, fault === 'jtag' ? [] : [0]);
    assert.equal(client.getSession()?.streaming, false);
  }
});

test('SWO discards bad data and releases only its own capture ID', async t => {
  mockSwoPlanner(t);
  for (const fault of ['gap', 'stale']) {
    const { commands, client, start } = swoProbe(fault);
    await assert.rejects(start(), /SWO/);
    assert.deepEqual(commands, [0, 1, 2, 5]);
    assert.ok(!client.getSession()?.reconnectRequired);
    assert.equal(client.getSession()?.streaming, false);
  }
});

test('continuous SWO streams past one MiB and retains a chronological raw tail', async t => {
  mockSwoPlanner(t);
  const { captureSwo } = await import('../src/engine/protocol/swo');
  let sent = 0, received = 0, released = false;
  const trace = await captureSwo(async request => {
    const op = request[0];
    const n = op === 2 ? 4095 : 0;
    const frame = new Uint8Array(24 + n);
    frame.set([1, op!, 0, op === 4 ? 2 : op === 0 || op === 5 ? 0 : 1]);
    const view = new DataView(frame.buffer);
    [42, 2000000, sent, 0, 8192].forEach((v, i) => view.setUint32(4 + i * 4, v, true));
    for (let i = 24; i < frame.length; i++) frame[i] = sent++ % 251;
    if (op === 5) released = true;
    return frame;
  }, 2000000, 0, () => received > 1100000, (chunk, total) => {
    assert.equal(released, false);
    received += chunk.length;
    assert.equal(total, received);
  });
  assert.ok(released);
  assert.equal(trace.total, received);
  assert.equal(trace.data.length, 1048576);
  assert.ok(trace.data.every((v, i) => v === (received - trace.data.length + i) % 251));
});

test('SWO reads the idle limit and checks it again before each START', async t => {
  mockSwoPlanner(t);
  for (const baud of [10_000, 8_000_000, 10_000_000, 20_000_000, 50_000_000]) {
    const { client, commands, start } = swoProbe('', Link.ArmSwd, baud);
    assert.deepEqual(await client.swoCapabilities(), { max_baud: baud });
    assert.equal(client.getSession()?.streaming, false);
    assert.deepEqual(commands, [0]);
    assert.equal((await start()).baud, baud);
    assert.deepEqual(commands, [0, 0, 1, 2, 4, 2, 5]);
  }
});

test('SWO queries advertised RATES and accepts continuous and discrete boundaries', async t => {
  mockSwoPlanner(t);
  for (const baud of [10_000, 8_000_000, 50_000_000]) {
    const { client, commands, start } = swoProbe('', Link.ArmSwd, baud, 50_000_000, [rates50, rates50]);
    assert.deepEqual(await client.swoCapabilities(), {
      max_baud: 50_000_000,
      rates: { min_baud: 10_000, max_baud: 50_000_000, continuous_max_baud: 8_000_000, discrete_bauds: [50_000_000] },
    });
    assert.deepEqual(commands, [0, 6]);
    assert.equal((await start()).baud, baud);
    assert.deepEqual(commands, [0, 6, 0, 6, 1, 2, 4, 2, 5]);
  }
});

test('SWO refreshes RATES even at the same ceiling and rejects a newly unsupported rate', async t => {
  mockSwoPlanner(t);
  const { client, commands, start } = swoProbe('', Link.ArmSwd, 20_000_000, 50_000_000,
    [rates20And50, rates50, rates20And50]);
  assert.deepEqual((await client.swoCapabilities()).rates?.discrete_bauds, [20_000_000, 50_000_000]);
  await assert.rejects(start(), /not supported/i);
  assert.deepEqual(commands, [0, 6, 0, 6]);
  assert.equal((await start()).baud, 20_000_000);
  assert.deepEqual(commands, [0, 6, 0, 6, 0, 6, 1, 2, 4, 2, 5]);
});

test('An advertised SWO RATES failure never falls back to the CAPS ceiling', async t => {
  mockSwoPlanner(t);
  const busy = swoProbe('receiver-busy', Link.ArmSwd, 2_000_000, 50_000_000, []);
  await assert.rejects(busy.start(), /busy/i);
  assert.deepEqual(busy.commands, [0]);
  for (const [reply, expected] of [
    [ProbeXStatus.UNSUPPORTED_OPCODE, /UNSUPPORTED_OPCODE/],
    [ProbeXStatus.UNAVAILABLE, /UNAVAILABLE/],
    [ProbeXStatus.BUSY, /BUSY/],
    [rates50.subarray(0, -1), /invalid SWO/i],
  ] as const) {
    const { client, commands, start } = swoProbe('', Link.ArmSwd, 2_000_000, 50_000_000, [reply]);
    await assert.rejects(start(), expected);
    assert.deepEqual(commands, [0, 6]);
    assert.equal(client.getSession()?.streaming, false);
    assert.ok(!client.getSession()?.reconnectRequired);
  }
});

test('SWO rejects timed-out or stale RATES without sending START on either link', async t => {
  mockSwoPlanner(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const stale of [false, true]) {
    const { client, commands, sent, start } = swoProbe('', Link.ArmSwd, 2_000_000, 50_000_000, [null]);
    const result = assert.rejects(start(), stale ? /session changed/ : /timeout/);
    await tick();
    assert.deepEqual(commands, [0, 6]);
    if (stale) {
      client.attach();
      client.receive({ ...sent[1]!, flags: ProbeXFlags.RESP, aux: 0, payload: rates50 });
    } else t.mock.timers.tick(3501);
    await result;
    assert.deepEqual(commands, [0, 6]);
    assert.equal(client.getSession()?.streaming, false);
    assert.ok(!client.getSession()?.reconnectRequired);
  }
});

test('SWO rejects malformed rates and limits before START', async t => {
  mockSwoPlanner(t);
  for (const baud of [9999, NaN, 12345.5, 0x1_0000_0000]) {
    const { commands, start } = swoProbe('', Link.ArmSwd, baud);
    await assert.rejects(start(), /Invalid SWO baud/);
    assert.deepEqual(commands, []);
  }
  for (const max of [0, 9999, 8_000_000, 10_000_000, 20_000_000]) {
    const { commands, start } = swoProbe('', Link.ArmSwd, Math.max(max + 1, 10_000), max);
    await assert.rejects(start(), /limit|maximum/);
    assert.deepEqual(commands, [0]);
  }
  const jtag = swoProbe('', Link.ArmJtag);
  await assert.rejects(jtag.client.swoCapabilities(), /idle SWD/);
  assert.deepEqual(jtag.commands, []);
});

test('SWO does not retry a rejected intermediate rate on a discrete 50 Mbaud probe', async t => {
  mockSwoPlanner(t);
  const { client, commands, start } = swoProbe('discrete', Link.ArmSwd, 20_000_000, 50_000_000);
  await assert.rejects(start(), /INVALID_ARGUMENT/);
  assert.deepEqual(commands, [0, 1]);
  assert.equal(client.getSession()?.streaming, false);
});

test('Unconfirmed SWO ownership blocks reuse, link release and JTAG until reconnect', async t => {
  mockSwoPlanner(t);
  for (const fault of ['start-lost', 'zero-id', 'more', 'release-lost', 'bad-release']) {
    const { client, commands, sent, start } = swoProbe(fault);
    await assert.rejects(start(), /SWO/);
    assert.equal(client.getSession()?.reconnectRequired, true, fault);
    assert.equal(client.getSession()?.streaming, false);
    assert.deepEqual(commands, fault.includes('release') ? [0, 1, 2, 4, 2, 5] : [0, 1]);
    const count = sent.length;
    await assert.rejects(start(), /reconnect/);
    await assert.rejects(client.swoCapabilities(), /reconnect/);
    await assert.rejects(client.releaseTransport(), /reconnect/);
    await assert.rejects(client.attachTransport(Link.ArmJtag, 1000000), /reconnect/);
    await client.close();
    assert.equal(sent.length, count);
    client.attach();
    assert.equal((await client.swoCapabilities()).max_baud, 2000000);
  }
});

test('Explicit SWO START refusal leaves the SWD session usable', async t => {
  mockSwoPlanner(t);
  const { client, commands, sent, start } = swoProbe('conflict');
  await assert.rejects(start(), /RESOURCE_CONFLICT/);
  assert.ok(!client.getSession()?.reconnectRequired);
  assert.equal((await client.swoCapabilities()).max_baud, 2000000);
  assert.deepEqual(commands, [0, 1, 0]);
  await client.close();
  assert.equal(sent.at(-1)?.opcode, 0x23);
});

test('An old SWO recording cannot send cleanup or change state on a replacement link', async t => {
  mockSwoPlanner(t);
  const { client, commands } = swoProbe();
  await assert.rejects(client.recordSwo(2000000, 1000, new AbortController().signal, () => {
    client.attach();
    client.getSession()!.streaming = true;
  }), /SWO/);
  assert.deepEqual(commands, [0, 1, 2]);
  assert.equal(client.getSession()?.streaming, true);
  assert.ok(!client.getSession()?.reconnectRequired);
});

test('SWO release failure still requires reconnect when the sink also fails', async t => {
  mockSwoPlanner(t);
  const { client, commands } = swoProbe('release-lost');
  await assert.rejects(client.recordSwo(2000000, 1000, new AbortController().signal, () => {
    throw Error('sink failed');
  }), /sink failed/);
  assert.deepEqual(commands, [0, 1, 2, 5]);
  assert.equal(client.getSession()?.reconnectRequired, true);
});

test('Closing a live SWO session drains and releases before giving up SWD', async t => {
  mockSwoPlanner(t);
  const { client, commands, sent } = swoProbe();
  let closing: Promise<void> | undefined;
  const trace = await client.recordSwo(2000000, 0, new AbortController().signal, () => {
    closing ??= client.close();
  });
  await closing;
  assert.deepEqual([...trace.data], [1, 65]);
  assert.deepEqual(commands, [0, 1, 2, 4, 2, 5]);
  assert.equal(sent.at(-1)?.opcode, 0x23);
  assert.equal(client.getSession(), null);
});

test('Losing the target during SWO prevents automatic renewal and cleanup on stale pins', async t => {
  mockSwoPlanner(t);
  const { client, commands, sent } = swoProbe();
  await assert.rejects(client.recordSwo(2000000, 0, new AbortController().signal, () => {
    client.markTargetLost();
  }), /SWO/);
  assert.deepEqual(commands, [0, 1, 2]);
  assert.equal(client.getSession()?.streaming, false);
  assert.equal(client.getSession()?.reconnectRequired, true);
  await assert.rejects(client.attachTransport(Link.ArmJtag, 1000000), /reconnect/);
  await client.close();
  assert.equal(sent.length, 3);
});

test('SWO rejects raw frames through the frozen tail and permits them after RELEASE', async t => {
  mockSwoPlanner(t);
  const { client, sent, commands, signal } = swoProbe();
  const rawRelease = () => client.sendRawRequest(0, 0x23, new Uint8Array());
  const chunks: number[] = [];
  await client.recordSwo(2_000_000, 0, signal, async (_, total) => {
    chunks.push(total);
    const count = sent.length;
    await assert.rejects(rawRelease(), /Stop capture/);
    assert.equal(sent.length, count);
  });
  assert.deepEqual(chunks, [1, 2]);
  assert.deepEqual(commands, [0, 1, 2, 4, 2, 5]);
  await rawRelease();
  assert.equal(sent.at(-1)?.opcode, 0x23);
});

test('Reserved outer SWO flags cannot confirm START, RELEASE or an unsupported command', async t => {
  mockSwoPlanner(t);
  for (const fault of ['start-flags', 'release-flags']) {
    const { client, commands, start } = swoProbe(fault);
    await assert.rejects(start(), fault === 'start-flags' ? /START unconfirmed/ : /RELEASE unconfirmed/);
    assert.equal(client.getSession()?.reconnectRequired, true);
    await assert.rejects(start(), /reconnect/);
    assert.deepEqual(commands, fault === 'start-flags' ? [0, 1] : [0, 1, 2, 4, 2, 5]);
  }
  const legacy = swoProbe('legacy-flags');
  await assert.rejects(legacy.start(), /Invalid SWO error response flags/);
  assert.deepEqual(legacy.commands, [0]);
  assert.ok(!legacy.client.getSession()?.reconnectRequired);
});

function lostCortex(fail = false) {
  const events: string[] = [];
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  class Session extends ProbeXSessionClient {
    attach() {
      this.scriptTarget = this.targetId;
      this.session = {
        activeTransport: { kind: Link.ArmSwd, arch: 'ARM_CORTEX_M', clockHz: 1000000 },
        streaming: false,
      } as ProbeXDiscoveredSession;
      this.webScript.run = async request => {
        events.push(request.action);
        await gate;
        if (fail) throw Error('CSW restore failed');
        events.push('restored');
        return 0;
      };
    }
    renew() { return this.renewTargetSession(); }
  }
  const client = new Session({
    label: 'mock', linkKind: 'webusb', isOpen: () => true, async open() {},
    async close() { events.push('closed'); },
    async sendFrame() { events.push('hello'); throw Error('stop at HELLO'); },
  }, {
    targetChipId: () => 'arm', onSessionUpdate() {}, onWireLog() {}, onDisconnected() {},
    onMetricsDelta() {}, onSamplingError() {}, onPeriodicBatch: handlePeriodicProbeBatch,
  });
  client.attach();
  return { client, events, finish };
}

test('lost Cortex poll drains the original script exactly once before USB close', async () => {
  const { client, events, finish } = lostCortex();
  client.markTargetLost();
  client.markTargetLost();
  const closing = client.close();
  assert.deepEqual(events, ['disconnect']);
  finish();
  await closing;
  assert.deepEqual(events, ['disconnect', 'restored', 'closed']);
});

test('lost Cortex poll restores before HELLO and blocks renewal on cleanup failure', async () => {
  for (const fail of [false, true]) {
    const { client, events, finish } = lostCortex(fail);
    client.markTargetLost();
    const renewing = client.renew();
    assert.deepEqual(events, ['disconnect']);
    finish();
    await assert.rejects(renewing, fail ? /CSW restore failed/ : /stop at HELLO/);
    if (fail) {
      assert.equal(client.getSession()?.reconnectRequired, true);
      await assert.rejects(client.close(), /CSW restore failed/);
    } else await client.close();
    assert.deepEqual(events, fail ? ['disconnect', 'closed'] : ['disconnect', 'restored', 'hello', 'closed']);
  }
});

test('desktop poll loss disconnects the owning Tauri session before close', async t => {
  const { client, events } = lostCortex();
  const transport = new ProbeXTauriUsbTransport();
  Object.assign(transport, { sessionId: 37, openFlag: true, close: async () => { events.push('closed'); } });
  Reflect.set(client, 'transport', transport);
  replaceGlobal(t, '__TAURI_INTERNALS__', {
    invoke: async (command: string, args: { sessionId: number; request: { action: string } }) => {
      assert.equal(command, 'cortex_lifecycle');
      assert.equal(args.sessionId, 37);
      events.push(args.request.action);
      return 0;
    },
  });
  client.markTargetLost();
  await client.close();
  assert.deepEqual(events, ['disconnect', 'closed']);
});

test('Cortex loss never sends a stale disconnect to a different target', async () => {
  const { client, events } = lostCortex();
  Reflect.set(client, 'scriptTarget', 'previous');
  client.markTargetLost();
  assert.equal(client.getSession()?.reconnectRequired, true);
  await client.close();
  assert.deepEqual(events, ['closed']);
});

test('Cortex switch drops the previous snapshot even when the new AP cannot halt', async t => {
  const { selectCore } = await import('../src/controllers/probeSessionController');
  const { client } = liveScope(t);
  const active = client.getSession()!.activeTransport!;
  Object.assign(active, { arch: 'ARM_CORTEX_M', kind: Link.ArmSwd });
  useDebugStore.setState({ focusAddress: 0x1234, stopLabel: 'old AP' });
  Object.assign(client, {
    isConnected: () => true,
    selectTargetCore: async () => undefined,
    getActiveCoreIndex: () => 3,
    haltForInspection: async () => { throw Error('AP status unavailable'); },
  });
  await selectCore(3);
  assert.equal(useUiStore.getState().errorBanner, 'AP status unavailable');
  assert.equal(useSessionStore.getState().activeCoreIndex, 3);
  assert.equal(useDebugStore.getState().status, 'uncertain');
  assert.equal(useDebugStore.getState().focusAddress, null);
  assert.equal(useDebugStore.getState().stopLabel, null);
  assert.equal(telemetryBus.switchingCore, false);
});
