// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import test from 'node:test';
import { crc32 } from 'node:zlib';
import { parseFirmwareInfoResponse, parseDebugTransportsResponse } from '../src/engine/protocol/control';
import { scopeRatesFor } from '../src/engine/scopeRates';
import { transportFrequenciesHz } from '../src/engine/attachPreference';
import { PicoCapture } from '../src/engine/protocol/picoCapture';
import { armScopeSource } from '../src/engine/session/capture';
import { readFileSync } from 'node:fs';
import { BUILTIN_CORTEX, registerImportedCortexTarget } from '../src/engine/cortexPackRegistry';
import { ProbeXSessionClient, ProbeXTauriUsbTransport } from '../src/engine/probexClient';
import type { IProbeXFrameTransport, ProbeXDiscoveredSession, ProbeXPeriodicSampleBatch } from '../src/engine/probeTypes';
import {
  decodeProbeXFrame, encodeProbeXFrame, ProbeXArmOp, ProbeXControlOp, ProbeXDebugTransportKind as Link,
  ProbeXFlags, ProbeXResponseError, ProbeXStatus, ProbeXTunnel, ProbeXVoltagePreset, type ProbeXFrame,
} from '../src/engine/protocol/frame';
import {
  buildArmRttPayload, buildArmStrictDumpPayload,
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

test('ARM word frames reject truncation, implicit padding and address wrap', () => {
  for (const words of [0, -1, 1.5, NaN, 2043]) {
    assert.throws(() => buildArmMemReadPayload(1e6, 0, words), /word range/);
  }
  for (const bytes of [0, 1, 3, 5, 2043 * 4]) {
    assert.throws(() => buildArmMemWritePayload(1e6, 0, new Uint8Array(bytes)), /word range/);
  }
  for (const addr of [-4, 1, 0xfffffffc, 0x100000000]) {
    assert.throws(() => buildArmMemReadPayload(1e6, addr, 2));
    assert.throws(() => buildArmMemWritePayload(1e6, addr, new Uint8Array(8)));
  }
  assert.throws(() => buildArmMemReadPayload(1e6, 0, 1, 256));
  assert.equal(buildArmMemWritePayload(1e6, 0, new Uint8Array(2042 * 4)).length, 8180);
  assert.equal(hex(buildArmMemReadPayload(1e6, 0xfffffffc, 1, 255)), '40420f00fcffffff0100ff00');
  assert.throws(() => parseArmCoreRegBatchResponse(new Uint8Array()), /register receipt/);
});

test('SWD failure messages keep sampled ACK 000 distinct from missing or invalid evidence', () => {
  const frame = {
    tunnelId: ProbeXTunnel.ArmCoreSight, flags: ProbeXFlags.RESP_ERROR, tag: 4,
    opcode: ProbeXArmOp.MEM_READ, aux: ProbeXStatus.IO_FAULT,
    payload: Uint8Array.of(0x53, 1, 8, 7),
  };
  for (const opcode of [ProbeXArmOp.MEM_READ, ProbeXArmOp.MEM_WRITE, ProbeXArmOp.CORE_REGISTER_BATCH]) {
    for (const ack of [0, 3, 5, 6, 7]) {
      const payload = Uint8Array.of(0x53, 1, 0x18, ack);
      const error = new ProbeXResponseError({ ...frame, opcode, payload });
      assert.ok(error.message.includes(`SWD request 0x18, ACK 0x0${ack}`));
      assert.equal(error.frame.payload, payload);
    }
  }
  for (const other of [
    { tunnelId: ProbeXTunnel.Control }, { opcode: ProbeXArmOp.EXECUTE_DAP_BATCH },
    { aux: ProbeXStatus.TIMEOUT }, { payload: new Uint8Array() },
    ...[[0x53, 1, 8], [0x53, 1, 8, 7, 0], [0x53, 2, 8, 7], [0x53, 1, 32, 7],
      [0x53, 1, 8, 1], [0x53, 1, 8, 2], [0x53, 1, 8, 4]].map(bytes => ({ payload: Uint8Array.from(bytes) })),
  ]) {
    assert.doesNotMatch(new ProbeXResponseError({ ...frame, ...other }).message, /SWD request/);
  }
});

test('a malformed memory write receipt stops the remaining chunks', async () => {
  const { client, sent, reply } = mockCortexSession();
  const write = client.writeMemory(0x20000000, new Uint8Array(8192));
  assert.equal(sent[0]!.opcode, ProbeXArmOp.MEM_WRITE);
  reply(sent[0]!, Uint8Array.of(0));
  await assert.rejects(write, /write receipt/);
  assert.equal(sent.length, 1);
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
    snapshot() { return this.armApSnapshot(); }
    bindWebPort(kind: 'apv1' | 'apv2', calls: string[]) {
      this.scriptTarget = this.targetId;
      Object.assign(this.webScript, {
        port: { kind, ap: this.armAp() },
        run: async (request: { action: string }) => { calls.push(request.action); return 0; },
        debug: async (op: string, ap: number) => {
          assert.equal(ap, this.armAp());
          calls.push(op);
          return { pc: 0x08000002, halted: false };
        },
      });
    }
    loseLink() { this.transport.isOpen = () => false; }
    selectChip(id: string) { this.callbacks.targetChipId = () => id; }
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
    receiveBulk(raw: Uint8Array) { this.handleIncomingBytes(raw); }
    receive(frame: ProbeXFrame) { this.handleIncomingBytes(encodeProbeXFrame(frame)); }
  }
  const client = new TestSession(transport, {
    targetChipId: () => target.id, onSessionUpdate() {}, onWireLog() {},
    onMetricsDelta() {}, onDisconnected() {},
    onSamplingError: error => errors.push(error),
    onPeriodicBatch: batch => batches.push(batch),
  });
  client.setAttachedArm();
  const reply = (frame: ProbeXFrame, payload = new Uint8Array(), flags: number = ProbeXFlags.RESP) =>
    client.receive({ ...frame, payload, flags });
  return { client, sent, streamDepth, batches, errors, reply, target };
}

test('discovery sends only identification commands independently of the previous target', async () => {
  for (const chip of ['', 'hpm6750evk2', 'stm32f103zet6']) {
    for (const kind of [Link.ArmSwd, Link.RiscvJtag, Link.RiscvCjtag, Link.ArmJtag]) {
      const { client, sent, reply } = mockCortexSession(kind);
      client.selectChip(chip);
      client.setDetached();
      const probe = client.probeTargetIdentity();
      let count = 0;
      const next = async () => {
        await new Promise(resolve => setImmediate(resolve));
        assert.ok(sent[count], 'expected a physical probe request');
        return sent[count++]!;
      };
      const first = await next();
      if (kind === Link.ArmSwd || kind === Link.ArmJtag) {
        if (kind === Link.ArmSwd) {
          assert.equal(first.opcode, ProbeXArmOp.PROBE_SWD);
          reply(first, Buffer.from('010000007724a02b', 'hex'));
          for (let i = 0; i < 4; i++) {
            const power = await next();
            assert.equal(power.opcode, ProbeXArmOp.TRANSFER_SWD);
            reply(power, i === 3 ? Uint8Array.of(1,0,0,0,0,0,0,240) : Uint8Array.of(1));
          }
        } else {
          assert.equal(first.opcode, ProbeXArmOp.ATTACH_JTAG);
          reply(first, Buffer.from('7724a02b', 'hex'));
          const dp = await next();
          assert.equal(dp.opcode, ProbeXArmOp.TRANSFER_SWD);
          reply(dp, Buffer.from('010000007724a02b', 'hex'));
        }
        const snapshot = await next();
        assert.equal(snapshot.opcode, ProbeXArmOp.NATIVE_DEBUG);
        assert.equal(snapshot.payload[0], 1);
        reply(snapshot, new Uint8Array(), ProbeXFlags.RESP_ERROR);
        const cpuid = await next();
        assert.equal(cpuid.opcode, ProbeXArmOp.MEM_READ);
        assert.deepEqual(cpuid.payload, buildArmMemReadPayload(1e6, 0xe000ed00, 1));
        reply(cpuid, Buffer.from('41c20f41','hex'));
      } else {
        assert.equal(first.opcode, ProbeXControlOp.CONFIGURE);
        assert.equal(first.payload[0], kind);
        const config = Buffer.alloc(12);
        config[0] = kind;
        reply(first, config);
        const info = await next();
        assert.equal(info.tunnelId, ProbeXTunnel.RiscvDebug);
        const payload = Buffer.alloc(41);
        payload.set([1, 31, kind]);
        payload.writeUInt32LE(0x1000563d, 11);
        payload.writeUInt32LE(0x71, 15);
        reply(info, payload);
      }
      const release = await next();
      assert.equal(release.opcode, ProbeXControlOp.RELEASE);
      reply(release);
      const identity = await probe;
      assert.equal(identity?.transport, kind);
      assert.equal(identity.coreName, kind === Link.ArmSwd || kind === Link.ArmJtag ? 'Cortex-M4' : 'Andes RV32');
      assert.equal(client.getSession()?.activeTransport, null);
      if (chip === '') {
        await assert.rejects(client.request(ProbeXTunnel.ArmCoreSight, ProbeXArmOp.MEM_READ), /不支持/);
        assert.equal(sent.length, count);
      }
    }
  }
  const {client, sent} = mockCortexSession();
  client.setDetached();
  client.getSession()!.transports = [];
  await assert.rejects(client.probeTargetIdentity(), /没有可用/);
  assert.equal(sent.length, 0);
});

test('DPv3 discovery follows ROM entries, verifies MEM-APs and restores the DAP', async t => {
  for (const scenario of [
    'RP2350', 'direct AP', 'nested', 'wide JTAG', 'invalid root', 'unknown component',
    'unterminated', 'wrong class', 'disabled', 'invalid CPUID', 'read fault', 'restore fault',
  ]) {
    await t.test(scenario, async () => {
      const wide = scenario === 'wide JTAG';
      const { client, sent, reply } = mockCortexSession(wide ? Link.ArmJtag : Link.ArmSwd);
      client.setDetached();
      client.selectChip('hpm5100evk');
      const probe = client.probeTargetIdentity();
      const failed = scenario === 'restore fault' ? assert.rejects(probe, /无法恢复调试端口/) : undefined;
      let count = 0;
      const next = async () => {
        await new Promise(resolve => setImmediate(resolve));
        assert.ok(sent[count], 'missing request');
        return sent[count++]!;
      };
      const dp = scenario === 'RP2350' ? 0x4c013477 : 0x6ba03477;
      const receipt = (data: number) => {
        const result = Buffer.alloc(8);
        result[0] = 1;
        result.writeUInt32LE(data >>> 0, 4);
        return result;
      };
      if (wide) {
        reply(await next(), Buffer.from('7724a02b', 'hex'));
        reply(await next(), receipt(dp));
      } else {
        reply(await next(), receipt(dp));
        for (let i = 0; i < 3; i++) reply(await next(), Uint8Array.of(1));
        reply(await next(), receipt(0xf0000040));
      }

      const root = wide ? 0x1_0000_8000 : scenario === 'RP2350' ? 0 : 0x8000;
      const base = scenario === 'direct AP' ? root : wide ? 0x2_0000_9000 : root ? 0x3000 : 0x2000;
      const regs = new Map<number, number>();
      const component = (address: number, arch: number) => {
        [13, arch ? 0x90 : 0x10, 5, 0xb1].forEach((v, i) => regs.set(address + 0xff0 + 4 * i, v));
        regs.set(address + 0xfbc, 0x47700000 | arch);
      };
      const mem = (address: number, id: number) => {
        component(address, 0xa17);
        regs.set(address + 0xdfc, id);
        regs.set(address + 0xd00, 0x3800052);
        regs.set(address + 0xd04, 0xe000edf0);
        regs.set(address + 0xdf4, wide ? 2 : 0);
        regs.set(address + 0xd08, wide ? 1 : 0);
      };
      component(root, 0xaf7);
      if (wide) {
        regs.set(root + 0xfc8, 1);
        regs.set(root, 0x1003);
        regs.set(root + 4, 1);
      } else if (!root) {
        regs.set(root, 0x2003);
      } else {
        regs.set(root, 0x1002); // Absent
        regs.set(root + 4, 0x2003);
        component(0xa000, 0); // Class 1 with signed offsets and a cycle
        regs.set(0xa000, 0xffffe003);
        regs.set(0xa004, 0x1003);
        mem(0xb000, 0x34770002); // APB, not system memory
        regs.set(0xa008, 0xffff9003);
        regs.set(0xa00c, 0x2003);
        mem(0xc000, 0x24770001);
      }
      mem(base, scenario === 'wrong class' ? 0x123 : 0x34770008);
      if (scenario === 'disabled') regs.set(base + 0xd00, 0x3800012);
      if (scenario === 'unknown component') regs.set(root + 0xfbc, 0x12300af7);
      if (scenario === 'unterminated') {
        for (let i = 0; i < 512; i++) regs.set(root + 4 * i, 0x1002);
      }
      const reads: number[] = [];
      let select = 0, high = 0, posted = 0, cleared = false;
      for (;;) {
        const f = await next();
        if (f.opcode === ProbeXControlOp.RELEASE) {
          reply(f);
          break;
        }
        assert.equal(f.opcode, ProbeXArmOp.TRANSFER_SWD);
        const flags = f.payload[4]!;
        const value = f.payload.length === 12 ? Buffer.from(f.payload).readUInt32LE(8) : 0;
        const address = high * 2 ** 32 + select + (flags & 12);
        if (flags === 8) select = value;
        else if (flags === 4 && select === 5) high = value;
        else if (flags === 0 && value === 30) cleared = true;
        else if (flags === 2) {
          assert.ok([1, 2, 3].includes(select));
          reply(f, receipt(select === 1 ? (wide ? 40 : 32) :
            select === 3 ? 1 : scenario === 'invalid root' ? 0 : root + 1));
          continue;
        } else if (flags === 14) {
          assert.ok(!wide);
          reply(f, receipt(posted));
          continue;
        } else if ((flags & 3) === 3) {
          if (scenario === 'unterminated') assert.ok(address < root + 1024 || address >= root + 0xf00);
          posted = regs.get(address) ?? 0;
          if ((address & 4095) === 0xd0c) {
            reads.push(address);
            assert.equal(regs.get(address - 8), 0xe000ed00);
            assert.equal(regs.get(address - 12), 0x3800042);
            assert.equal(regs.get(address - 4), 0);
            if (scenario === 'read fault' && reads.length === 1) {
              reply(f, Uint8Array.of(4));
              continue;
            }
            posted = address !== base + 0xd0c ? 0x410fc241 : scenario === 'invalid CPUID' ? 0xffffffff : 0x411fd210;
          }
          reply(f, receipt(wide ? posted : 0));
          continue;
        } else {
          assert.ok([1, 5, 9].includes(flags), 'no target data writes');
          assert.ok([base, 0xc000].includes(address - (address % 4096)));
          if (scenario !== 'restore fault' || value !== 0xe000edf0) regs.set(address, value);
        }
        reply(f, Uint8Array.of(1, 0, 0, 0));
      }
      assert.equal(select, 0);
      assert.equal(high, 0);
      assert.equal(regs.get(base + 0xd00), scenario === 'disabled' ? 0x3800012 : 0x3800052);
      assert.equal(regs.get(base + 0xd08), wide ? 1 : 0);
      if (failed) {
        await failed;
        assert.equal(client.getSession()?.reconnectRequired, true);
      } else {
        const identity = await probe;
        assert.equal(regs.get(base + 0xd04), 0xe000edf0);
        assert.equal(cleared, scenario === 'read fault');
        if (['invalid root', 'unknown component', 'unterminated'].includes(scenario)) {
          assert.deepEqual(reads, []);
          assert.equal(identity?.cpuid, undefined);
        } else if (['read fault', 'wrong class', 'disabled', 'invalid CPUID'].includes(scenario)) {
          assert.equal(identity?.coreName, 'Cortex-M4');
          assert.equal(reads.at(-1), 0xcd0c);
        } else {
          assert.deepEqual(reads, [base + 0xd0c]);
          assert.equal(identity?.coreName, 'Cortex-M33');
        }
      }
    });
  }
});

test('discovery rejects unconfirmed release and never probes the next transport', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tick = () => new Promise<void>(resolve => setImmediate(resolve));
  for (const failure of ['refused', 'timeout', 'unplug', 'no target']) {
    const { client, sent, reply } = mockCortexSession();
    client.setDetached();
    client.selectChip('');
    const session = client.getSession()!;
    session.transports.push({ ...session.transports[0]!, kind: Link.RiscvJtag });
    const result = assert.rejects(client.probeTargetIdentity(), error => {
      assert.match(String(error), /无法确认探测接口已释放/);
      if (failure !== 'no target') assert.match(String(error), /DPIDR 0x2BA02477/);
      return true;
    });
    await tick();
    assert.equal(sent[0]?.opcode, ProbeXArmOp.PROBE_SWD);
    if (failure !== 'no target') {
      reply(sent[0]!, Buffer.from('010000007724a02b', 'hex'));
      await tick();
      if (failure === 'unplug') client.loseLink();
    }
    reply(sent.at(-1)!, new Uint8Array(), ProbeXFlags.RESP_ERROR);
    await tick();
    if (failure !== 'unplug') {
      const release = sent.at(-1)!;
      assert.equal(release.opcode, ProbeXControlOp.RELEASE);
      if (failure === 'timeout') t.mock.timers.tick(3501);
      else client.receive({ ...release, flags: ProbeXFlags.RESP_ERROR, aux: ProbeXStatus.UNAVAILABLE });
    }
    await result;
    assert.equal(client.getSession()?.reconnectRequired, true);
    assert.ok(!sent.some(f => f.tunnelId === ProbeXTunnel.Control && f.opcode === ProbeXControlOp.CONFIGURE));
    const before = sent.length;
    await assert.rejects(client.probeTargetIdentity(), /当前连接状态不允许探测/);
    assert.equal(sent.length, before);
  }
});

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

test('DPv3 Scope uses the selected APv2 component for continuous captures and reports overflow', async () => {
  const { client, sent, errors } = mockCortexSession();
  const regions = [{ addr: 0x20040000, bytes: 4 }];
  const active = client.getSession()!.activeTransport!;
  active.idcodeOrDpidr = 0x4c013477;
  active.clockHz = 30_000_000;
  client.armMonitorBase = async ap => {
    assert.equal(ap, 0);
    return 0x123400002000;
  };
  await client.startPeriodicSampling(regions, 5, 4, true);
  const req = sent[0]!;
  assert.equal(req.opcode, ProbeXArmOp.STRICT_DUMP);
  assert.equal(req.payload.length, 27);
  const data = new DataView(req.payload.buffer, req.payload.byteOffset);
  assert.equal(data.getUint16(5, true), 0);
  assert.equal(data.getUint16(11, true), 0);
  assert.equal(data.getBigUint64(19, true), 0x123400002000n);
  client.receive({ ...req, flags: ProbeXFlags.STREAM_ERROR, aux: ProbeXStatus.OVERFLOW, payload: new Uint8Array() });
  assert.deepEqual(errors, ['OVERFLOW']);
  assert.equal(client.getActiveStreamTag(), null);
  assert.equal(sent.length, 1);
  client.armMonitorBase = async () => 0x2345;
  await assert.rejects(client.startPeriodicSampling(regions, 5), /APv2 window/);
  client.armMonitorBase = async () => { client.setDetached(); return 0x2000; };
  await assert.rejects(client.startPeriodicSampling(regions, 5), /target changed/);
  assert.equal(sent.length, 1);
});

test('Scope drains batched STRICT_DUMP data before STOP and rejects broken envelopes atomically', async () => {
  const { client, sent, batches, errors, reply } = mockCortexSession();
  await client.startPeriodicSampling([{ addr: 0x20000000, bytes: 4 }], 250);
  const req = sent[0]!;
  const frame = (index: number) => {
    const payload = new Uint8Array(32);
    const view = new DataView(payload.buffer);
    view.setUint32(0, 1_000_000, true);
    view.setUint16(4, 4, true);
    view.setUint16(6, index, true);
    view.setUint16(8, 1, true);
    view.setBigUint64(20, BigInt(index + 1), true);
    view.setUint32(28, index, true);
    return encodeProbeXFrame({ ...req, flags: ProbeXFlags.STREAM_MORE, payload });
  };
  const joined = Uint8Array.of(...frame(0), ...frame(1));
  client.receiveBulk(joined.subarray(0, joined.length - 1));
  const mixed = joined.slice();
  mixed[frame(0).length + 2] = joined[2]! ^ 1;
  client.receiveBulk(mixed);
  assert.equal(batches.length, 0);
  const stop = client.stopPeriodicSampling();
  await new Promise(resolve => setImmediate(resolve));
  client.receiveBulk(joined);
  client.receive({ ...req, flags: ProbeXFlags.STREAM_ERROR, aux: ProbeXStatus.CANCELLED, payload: new Uint8Array() });
  reply(sent[1]!);
  await stop;
  assert.deepEqual(batches.map(b => b.records[0]?.ticks), [1n, 2n]);
  assert.equal(client.getSession()?.streamSamplesRx, 2);
  assert.deepEqual(errors, []);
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
  const samples = batches[0]!.records.map(record => record.data);
  assert.equal(samples[0]!.buffer, samples[1]!.buffer);
  assert.deepEqual(samples.map(data => new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(0, true)),
    [0x33445566, 0x77889900]);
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
for (const kind of ['apv1', 'apv2'] as const) {
  test(`bound ${kind} WebUSB session keeps breakpoint ownership and execution together`, async () => {
    const { client, sent } = mockCortexSession();
    const calls: string[] = [];
    client.bindWebPort(kind, calls);
    await client.installBreakpoint(0x08000000, 3);
    assert.equal((await client.step()).pc, 0x08000002);
    await client.resume();
    await client.removeBreakpoint(3);
    await client.clearCortexDebugPoints();
    assert.deepEqual(calls, ['install_breakpoint', 'beforeGo', 'step', 'afterHalt',
      'beforeGo', 'resume', 'remove_breakpoint', 'clear_breakpoints']);
    client.selectChip('another-target');
    await assert.rejects(client.installBreakpoint(0x08000000), /target changed/);
    assert.equal(sent.length, 0);
  });
}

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
    let received = 0;
    const nextFrame = async () => {
      const deadline = performance.now() + 1500;
      while (!sent[received] && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 1));
      assert.ok(sent[received], 'Expected SWD request ' + received);
      return sent[received++]!;
    };
    const first = await nextFrame();
    if (typeof target === 'number') {
      assert.equal(first.opcode, ProbeXArmOp.EXECUTE_DAP_BATCH);
      assert.equal(hex(first.payload), '40420f000300010007087756341201000000');
      reply(first, Buffer.from('0100ffff00000000010000007724a02b77563412', 'hex'));
    } else {
      assert.equal(first.opcode, ProbeXArmOp.PROBE_SWD);
      reply(first, Buffer.from('010000007724a02b', 'hex'));
    }
    for (const body of ['000000001e000000', '0800000000000000', '0400000000000050']) {
      const frame = await nextFrame();
      assert.equal(frame.opcode, ProbeXArmOp.TRANSFER_SWD);
      assert.equal(hex(frame.payload), '40420f00' + body);
      reply(frame, Uint8Array.of(1, 0, 0, 0));
    }
    for (const status of [0x70, 0xf0]) {
      const frame = await nextFrame();
      assert.equal(client.getSession()?.activeTransport, null);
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
  let rollbackFails = false;
  type Request = import('../src/engine/webCortex').ScriptRequest;
  function execute(request: Request) {
    if (request.action === 'attach') {
      log.push(request.target.processor!);
      assert.equal(request.target.securityState, request.target.ap === 0 ? 'disabled' : undefined);
      assert.equal(request.target.processor, 'cm33_core' + request.target.ap);
      if (denied && request.target.ap) throw Error('CPU1 closed');
      if (rollbackFails && !request.target.ap) throw Error('AP0 WAIT');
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
    private ap?: number;
    postMessage({request}: {request: Request}) {
      try {
        if (request.action === 'debug') {
          assert.equal(request.ap, this.ap);
          assert.ok(['clear_breakpoints', 'step', 'resume'].includes(request.operation));
          this.onmessage({data: {kind: 'done', value: { pc: 256, halted: request.operation !== 'resume' }}});
          return;
        }
        const value = execute(request);
        if (request.action === 'attach') this.ap = request.target.ap;
        const port = request.action === 'disconnect' ? undefined : { kind: 'apv1', ap: this.ap };
        this.onmessage({data: {kind: 'done', value, port}});
      } catch (error) { this.onmessage({data: {kind: 'done', error: String(error)}}); }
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
    Object.assign(transport, { isOpen: () => true });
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
    await client.attachTransport(Link.ArmSwd, 1_000_000);
    denied = rollbackFails = true;
    await assert.rejects(client.selectTargetCore(1), /CPU1 closed.*AP0 WAIT.*reconnect/);
    assert.equal(client.getSession()?.reconnectRequired, true);
    assert.match(client.getSession()?.reconnectReason ?? '', /CPU1 closed.*AP0 WAIT/);
    assert.deepEqual(log.slice(-3), ['disconnect', 'cm33_core1', 'cm33_core0']);
    rollbackFails = false;
  }
});

test('slow SWD snapshots negotiate once per session and leave unresolved DPv3 untouched', async () => {
  const { client, sent, reply } = mockCortexSession();
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const data = new Uint8Array(32);
  data.set([2, 0, 255, 255]);
  data[8] = data[20] = 1;
  for (const high of [0xfb, 0xff]) {
    client.setAttachedArm();
    for (let n = 0; n < 2; n++) {
      const snapshot = client.snapshot();
      await tick();
      if (!n) {
        const caps = sent.shift()!;
        assert.equal(caps.opcode, ProbeXArmOp.GET_DFP_CAPS);
        reply(caps, Uint8Array.of(1, 16, 0, 0, 0xfb, high, 0, 0, 32, 78, 0, 0));
        await tick();
      }
      const packet = sent.shift()!;
      assert.equal(packet.opcode, ProbeXArmOp.EXECUTE_DAP_BATCH);
      assert.equal(packet.payload[5], high === 0xff ? 0xc0 : 0x80);
      reply(packet, data);
      await snapshot;
    }
  }
  client.getSession()!.activeTransport!.idcodeOrDpidr = 0x3001;
  await assert.rejects(client.snapshot(), /No APv2 route/);
  assert.equal(sent.length, 0);
});

test('MEM-AP snapshot reads IDR and CSW on the same AP and checks both receipts', async () => {
  const { buildArmApSnapshot, parseArmApSnapshot } = await import('../src/engine/protocol/arm');
  for (const link of [Link.ArmSwd, Link.ArmJtag]) {
    const body = buildArmApSnapshot(1000000, link, 3);
    assert.equal(buildArmApSnapshot(1000000, link, 3, true)[5], link === Link.ArmSwd ? 128 : 0);
    assert.deepEqual([...body.slice(4)], [link,0,2,0,6,8,3,3,0xfc,0,0,0,0,0,6,8,3,3,0,0,0,0,0,0]);
  }
  const base = 0x1_0000_4000;
  for (const clock of [100000, 1000000, 20000000]) {
    const packet = buildArmApSnapshot(clock, Link.ArmSwd, 3, true, base, true);
    assert.deepEqual([...packet.slice(4, 11)], [3, 0xc0, 2, 0, 8, 16, 1]);
    assert.equal(new DataView(packet.buffer).getBigUint64(14, true), BigInt(base + 0xdfc));
    assert.equal(new DataView(packet.buffer).getBigUint64(32, true), BigInt(base + 0xd00));
  }
  for (const invalid of [1, -4096, 2 ** 52])
    assert.throws(() => buildArmApSnapshot(1000000, Link.ArmSwd, 3, true, invalid));
  assert.throws(() => buildArmApSnapshot(1000000, Link.ArmSwd, 256));
  const data = new Uint8Array(32);
  data.set([2, 0, 255, 255]);
  data[8] = data[20] = 1;
  new DataView(data.buffer).setUint32(12, 0x24770011, true);
  new DataView(data.buffer).setUint32(24, 0x40800042, true);
  assert.deepEqual(parseArmApSnapshot(data), [0x24770011, 0x40800042]);
  for (const offset of [0, 2, 4, 5, 8, 9, 16, 20, 21, 28]) {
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

test('Lite and HSLink Pro budget short SWD APv1 periods independently of APv2 and JTAG', () => {
  for (const profile of [3, 6]) {
    const {client} = mockCortexSession();
    const session = client.getSession()!;
    session.firmware = parseFirmwareInfoResponse(Uint8Array.of(1, profile, 0, 0, 0));
    const link = session.activeTransport!;
    const fastest = () => scopeRatesFor(session, [{addr: 0x20000000, bytes: 4}]).periods.at(-1);
    link.idcodeOrDpidr = 0x1ba01477;
    for (const [clock, expected] of [[10e6, 20], [12e6, 10], [15e6, 10], [18e6, 8], [20e6, 6], [30e6, 5]] as const) {
      link.clockHz = clock;
      assert.equal(fastest(), expected);
      if (clock === 20e6 || clock === 30e6) {
        for (const words of [2, 3, 4]) {
          const periods = scopeRatesFor(session, [{addr: 0x20000000, bytes: words * 4}]).periods;
          assert.equal(periods.at(-1), words * expected);
          assert.ok(!periods.includes(expected));
        }
        assert.ok(!scopeRatesFor(session, [{addr: 0x2000000c, bytes: 8}]).periods.includes(expected));
      }
    }
    link.idcodeOrDpidr = 0x4c013477;
    assert.equal(fastest(), 5);
    link.idcodeOrDpidr = 0x1ba01477;
    link.kind = Link.ArmJtag;
    assert.equal(fastest(), 5);
  }
});

test('APv1 rate selection and burst routing count each 1 KiB MEM-AP window', () => {
  const hz = 30_000_000;
  const crossing = [{addr: 0x200003fc, bytes: 8}];
  const within = [{addr: 0x2000000c, bytes: 8}];
  const ending = [{addr: 0x200003f8, bytes: 8}];
  // A single foreground window costs 5 transfers. Crossing the boundary
  // adds TAR and RDBUFF, taking 322 clocks instead of 230.
  assert.equal(armScopeSource(Link.ArmSwd, hz, within, 10), 'burst');
  assert.equal(armScopeSource(Link.ArmSwd, hz, crossing, 10), 'host');
  assert.equal(armScopeSource(Link.ArmSwd, hz, crossing, 11), 'burst');
  assert.equal(armScopeSource(Link.ArmSwd, hz, ending, 10), 'burst');
  for (const profile of [3, 6]) {
    const {client} = mockCortexSession();
    const session = client.getSession()!;
    session.firmware = parseFirmwareInfoResponse(Uint8Array.of(1, profile, 0, 0, 0));
    session.activeTransport!.idcodeOrDpidr = 0x1ba01477;
    session.activeTransport!.clockHz = hz;
    assert.ok(scopeRatesFor(session, within).periods.includes(10));
    assert.ok(scopeRatesFor(session, ending).periods.includes(10));
    assert.equal(scopeRatesFor(session, crossing).periods.at(-1), 20);
    // A separate third word adds three transfers, taking 460 clocks.
    const extra = [...crossing, {addr: 0x20000800, bytes: 4}];
    assert.equal(armScopeSource(Link.ArmSwd, hz, extra, 15), 'host');
    assert.equal(armScopeSource(Link.ArmSwd, hz, extra, 16), 'burst');
  }
});

test('compact SWD groups keep their requested period, byte width and automatic framing', async () => {
  for (const [clockHz, tick] of [[20e6, 6], [30e6, 5]] as const) {
    for (const words of [2, 3, 4]) {
      const {client, sent} = mockCortexSession();
      client.getSession()!.activeTransport!.clockHz = clockHz;
      const period = words * tick;
      await client.startPeriodicSampling([{addr: 0x20000000, bytes: words * 4}], period, 16, true);
      const payload = sent[0]!.payload;
      const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
      assert.equal(view.getUint16(5, true), Math.floor(100000 / period));
      assert.equal(view.getUint32(7, true), period);
      assert.equal(view.getUint16(11, true), 0);
      assert.equal(view.getUint16(17, true), words * 4);
    }
  }
});

test('strict SWD terminal WAIT is distinct from startup BUSY and never repeats the burst', async () => {
  const { client, sent, errors } = mockCortexSession();
  client.getSession()!.activeTransport!.clockHz = 30e6;
  await client.startPeriodicSampling([{addr: 0x20000000, bytes: 4}], 5, 16, true);
  client.receive({ ...sent[0]!, flags: ProbeXFlags.STREAM_ERROR, aux: ProbeXStatus.BUSY,
    payload: Uint8Array.of(0x53, 2, 15, 2, 1, 0, 0, 0) });
  assert.deepEqual(errors, ['SWD WAIT (group 2, word 1)']);
  assert.equal(sent.length, 1);
  assert.equal(client.getSession()?.streaming, false);
});

test('adaptive short APv1 bursts let the probe size frames without becoming continuous', async () => {
  for (const [clockHz, periodUs] of [[20_000_000, 6], [30_000_000, 5], [20_000_000, 10], [30_000_000, 8], [20_000_000, 32]] as const) {
    const { client, sent } = mockCortexSession();
    client.getSession()!.activeTransport!.clockHz = clockHz;
    await client.startPeriodicSampling([{addr: 0x20000000, bytes: 4}], periodUs, 16, true);
    assert.equal(client.getSession()?.sampleSource, 'burst');
    const { payload } = sent[0]!;
    const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    assert.equal(view.getUint16(5, true), Math.floor(100_000 / periodUs));
    assert.equal(view.getUint32(7, true), periodUs);
    assert.equal(view.getUint16(11, true), 0);
  }
});

test('SWD bursts rotate tags and drain the last batch without a continuous STOP', async () => {
  const {client, sent, batches} = mockCortexSession();
  await client.startPeriodicSampling([{addr: 0x20000000, bytes: 4}], 1000, 16, true);
  assert.equal(client.getSession()?.sampleSource, 'burst');
  const header = new DataView(sent[0]!.payload.slice().buffer);
  assert.equal(header.getUint16(5, true), 100);
  assert.equal(header.getUint16(11, true), 16);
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

test('WebUSB APv2 release drains the last status read and renews tokens before reattach', async () => {
  const { client, sent, reply } = mockCortexSession();
  const calls: string[] = [];
  client.bindWebPort('apv2', calls);
  const poll = client.pollTargetHalted();
  await Promise.all([poll, client.releaseTransport()]);
  assert.equal(calls[0], 'status');
  assert.equal(calls.at(-1), 'disconnect');
  assert.equal(sent.length, 0);
  client.setDetached();
  const attach = client.attachTransport(Link.ArmSwd, 1_000_000);
  assert.equal(sent[0]!.opcode, ProbeXControlOp.HELLO);
  reply(sent[0]!);
  await assert.rejects(attach, /HELLO/);
  assert.equal(sent.length, 1);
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

function picoInfo(profile = 8, label = '') {
  return parseFirmwareInfoResponse(Uint8Array.of(1, profile, 5, 0, 0, ...Buffer.from('0.5.6')), label);
}

test('Pico 1 profile and all six transport clocks match the 0.5.6 control replies', () => {
  const fw = picoInfo();
  assert.deepEqual([fw.profileName, fw.board, fw.version], ['ProbeX Pico 1', 'pico1', '0.5.6']);
  // Control 0x20 from the compiled RP2040 firmware.
  const links = parseDebugTransportsResponse(Buffer.from([
    '06000000',
    '0101000040787d01ff9f1002000000000000000020080000',
    '0201000040787d01ff9f1002000000000000000020080000',
    '0301bb0040787d01ff9f1002000000000000000020080000',
    '0401bb0040787d01ff9f1002000000000000000020080000',
    '0501010080969800ff0700000000000000000000e0ff0100',
    '0601010040787d017f9714020000000000000000e0ff0100',
  ].join(''), 'hex'));
  assert.deepEqual(links.map(l => transportFrequenciesHz(l).length), [17, 17, 17, 17, 22, 26]);
  assert.deepEqual(links.map(l => transportFrequenciesHz(l).at(-1)), [25e6, 25e6, 25e6, 25e6, 10e6, 25e6]);
  assert.equal(picoInfo(7, 'ProbeX Ethernet').profileName, 'ProbeX Ethernet');
  assert.equal(picoInfo(7, 'PXP2-TEST').board, 'pico2');
  assert.equal(picoInfo(7, 'ProbeX Pro (Tauri nusb)').board, 'akalink_pro');
  assert.equal(picoInfo(7, 'PXPRO-123').profileName, 'ProbeX Pro');
  assert.equal(picoInfo(7, 'PXETH-123').board, undefined);
  const info = Uint8Array.of(1, 7, 0, 0, 0);
  for (const [hz, board] of [[30e6, 'pico2'], [20e6, 'akalink_pro']] as const) {
    links[5]!.maxHz = hz;
    assert.equal(parseFirmwareInfoResponse(info, '', links).board, board);
  }
});

test('Pico 1 SWD and JTAG use timed 0x07 responses at 100 Hz and 1 kHz and drain before restarting', async () => {
  for (const kind of [Link.ArmSwd, Link.ArmJtag]) {
    const { client, sent, batches, errors, reply } = mockCortexSession(kind);
    const session = client.getSession()!;
    session.firmware = picoInfo();
    session.activeTransport!.clockHz = 25e6;
    for (const us of [10000, 1000]) {
      await client.startPeriodicSampling([{addr: 0x20000004, bytes: 4}, {addr: 0x20000010, bytes: 8}], us, 16, true);
      const req = sent.at(-1)!;
      assert.equal(req.opcode, 7);
      assert.equal(session.firmware.version, '0.5.6');
      const count = 100000 / us;
      assert.equal(hex(req.payload), '40787d0100040000200400' + (us === 10000 ? '0a0010270000' : '6400e8030000') + '100000200800');
      const data = Buffer.alloc(8 + count * 20);
      data.writeUInt32LE(1e6);
      data.writeUInt16LE(12, 4);
      data.writeUInt16LE(count, 6);
      for (let i = 0; i < count; i++) {
        data.writeBigUInt64LE(BigInt(i * us), 8 + i * 20);
        data.writeUInt32LE(i + 1, 16 + i * 20);
      }
      reply(req, Uint8Array.from(data));
      assert.equal(batches.at(-1)!.records.at(-1)!.timestampMs, (count - 1) * us / 1000);
      assert.equal(sent.at(-1)!.opcode, 7);
      assert.notEqual(sent.at(-1)!.tag, req.tag);
      const stop = client.stopPeriodicSampling();
      reply(sent.at(-1)!, Uint8Array.from(data));
      await stop;
      assert.equal(client.getSession()!.streaming, false);
    }
    assert.deepEqual(errors, []);
  }
});

function picoGrid(first: number, interval: number) {
  const data = Buffer.alloc(13 + 4 + 1024 + 4);
  const raw = Buffer.alloc(2052);
  const initial = 0xffff00;
  data.writeUInt32LE(first);
  data.writeUInt32LE(initial, 4);
  data.writeUInt16LE(interval, 8);
  data[10] = 1;
  data.writeUInt32LE((((initial + 2 * interval + 13) & 0xffffff) * 256) + 2, 11);
  data.writeUInt16LE(1024, 15);
  raw.writeUInt32LE(first);
  for (let i = 0; i < 256; i++) {
    raw.writeUInt32LE((initial + i * interval + (i >= 2 ? 13 : 0)) & 0xffffff, 4 + 8 * i);
    raw.writeUInt32LE(first + i, 8 + 8 * i);
    data.writeUInt32LE(first + i, 17 + i * 4);
  }
  data.writeUInt32LE(crc32(raw), data.length - 4);
  return data;
}

test('Pico 1 and 2 use their own SysTick grids, preserve re-anchors across wrap and check lane CRC', () => {
  for (const [model, hz, interval] of [['pico1', 25e6, 625], ['pico2', 30e6, 750]] as const) {
    const stream = new PicoCapture(model, hz, 3, [{addr: 0x2000000c, bytes: 4}], 5);
    assert.equal(stream.opcode, 0x10);
    assert.equal(hex(stream.payload.slice(4, 9)), '0300000020');
    assert.equal(hex(stream.payload.slice(13)), '040864');
    const grid = picoGrid(0, interval);
    // CRC emitted by the published RP2040 v0.5.6 encoder for this vector.
    if (model === 'pico1') assert.equal(grid.readUInt32LE(grid.length - 4), 0xe940d8f6);
    grid[17] = 1;
    assert.throws(() => stream.decode(grid, false), /CRC/);
    grid[17] = 0;
    const { records, timerHz } = stream.decode(grid, false)!;
    assert.equal(records.length, 256);
    assert.equal(timerHz, hz * 5);
    assert.equal(hex(records[255]!.data), 'ff000000');
    assert.equal(Math.round((records[2]!.timestampMs - records[0]!.timestampMs) * timerHz / 1000), 2 * interval + 13);
    assert.throws(() => stream.decode(grid, false), /Missing/);
  }
});

test('Pico 1 multi-region 0x10 parses coalesced frames, drains on CRC failure and reports failed starts', async () => {
  const { client, sent, batches, errors } = mockCortexSession();
  const session = client.getSession()!;
  session.firmware = picoInfo();
  session.activeTransport!.clockHz = 25e6;
  const regions = [{addr: 0x20000000, bytes: 8}, {addr: 0x20000020, bytes: 8}];
  const rates = scopeRatesFor(session, regions).periods;
  assert(rates.includes(20) && !rates.includes(10));
  await client.startPeriodicSampling(regions, 20, 16, true);
  const req = sent[0]!;
  assert.equal(req.opcode, 0x10);
  assert.equal(hex(req.payload.slice(13)), '07c4090800200000200800');
  const block = (first: number) => {
    const body = Buffer.alloc(8 + 64 * 20);
    body.writeUInt32LE(first);
    for (let i = 0; i < 64; i++) {
      body.writeUInt32LE((0xffff00 + (first+i) * 2500 + (first+i >= 2 ? 13 : 0)) & 0xffffff, 4 + i*4);
      for (let k = 0; k < 4; k++) body.writeUInt32LE((first+i)*4 + k, 260 + i*16 + k*4);
    }
    body.writeUInt32LE(crc32(body.subarray(0, -4)), body.length - 4);
    if (!first) assert.equal(body.readUInt32LE(body.length - 4), 0x2204df15);
    return encodeProbeXFrame({...req, flags: ProbeXFlags.STREAM_MORE, payload: body});
  };
  client.receiveBulk(Buffer.concat([block(0), block(64)]));
  assert.equal(batches.length, 2);
  assert.equal(hex(batches[1]!.records[0]!.data), '00010000010100000201000003010000');
  const bad = block(128);
  bad[100] = 42;
  client.receiveBulk(bad);
  client.receiveBulk(block(192));
  assert.equal(batches.length, 3);
  assert.equal(batches[2]!.first, 192);
  assert.equal(batches[2]!.gap, true);
  assert.equal(hex(batches[2]!.records[0]!.data), '00030000010300000203000003030000');
  assert.equal(client.getSession()!.streaming, true);
  client.receive({...req, flags: ProbeXFlags.STREAM, payload: new Uint8Array(28)});
  assert.match(errors[0]!, /CRC/);
  assert.equal(sent.length, 1);
  await client.startPeriodicSampling(regions, 20, 16, true);
  client.receive({...sent[1]!, flags: ProbeXFlags.RESP_ERROR, aux: ProbeXStatus.UNAVAILABLE});
  assert.equal(client.getSession()!.streaming, false);
  assert.equal(errors[1], 'UNAVAILABLE');
});

test('Pico high-rate capture rearms only on a complete terminal frame and drains without sending Lite STOP', async () => {
  const { client, sent, batches, errors } = mockCortexSession();
  const session = client.getSession()!;
  session.firmware = picoInfo();
  session.activeTransport!.clockHz = 25e6;
  await client.startPeriodicSampling([{addr: 0x20000000, bytes: 4}], 10, 16, true);
  function receiveBurst(request: ProbeXFrame) {
    const count = Buffer.from(request.payload).readUInt32LE(9);
    for (let first = 0; first < count; first += 256) {
      const payload = picoGrid(first, 1250);
      client.receive({...request, flags: ProbeXFlags.STREAM_MORE, payload});
    }
    const payload = Buffer.alloc(28);
    payload.writeUInt32LE(count);
    payload.writeUInt32LE(1250, 24);
    client.receive({...request, flags: ProbeXFlags.STREAM, payload});
    return count;
  }
  const count = receiveBurst(sent[0]!);
  assert.equal(sent.length, 2);
  assert.notEqual(sent[0]!.tag, sent[1]!.tag);
  const end = batches.at(-1)!.records.at(-1)!.timestampMs;
  const stop = client.stopPeriodicSampling();
  receiveBurst(sent[1]!);
  await stop;
  assert(batches[count / 256]!.records[0]!.timestampMs > end);
  assert.equal(client.getSession()!.streamSamplesRx, count * 2);
  assert.equal(sent.length, 2);
  assert.deepEqual(errors, []);
});

function constantPicoLanes(interval: number, values: number[], selection: number) {
  const bank = values.length > 1;
  const header = bank ? 143 : 11;
  const data = Buffer.alloc(header + values.length * 10);
  data.writeUInt32LE(0xfffffe, 4);
  if (bank) {
    data[8] = selection;
    data[9] = 10;
    data.writeUInt32LE(interval, 11);
    data.fill(0x77, 15, header);
  } else data.writeUInt16LE(interval, 8);
  for (const [j, word] of values.entries()) {
    const raw = Buffer.alloc(4 + 256 * 8);
    for (let i = 0; i < 256; i++) {
      raw.writeUInt32LE((0xfffffe + interval * i) & 0xffffff, 4 + 8 * i);
      raw.writeUInt32LE(word, 8 + 8 * i);
    }
    const start = header + j * 10;
    data.writeUInt16LE(4, start);
    data.writeUInt32LE(word, start + 2);
    data.writeUInt32LE(crc32(raw), start + 6);
  }
  return data;
}

test('Pico adaptive grids retain exact ticks across wrap and never offer a fractional rate on other links', () => {
  const { client } = mockCortexSession();
  const session = client.getSession()!;
  const single = [{ addr: 0x20000008, bytes: 4 }];
  const rates = () => scopeRatesFor(session, single).periods;
  assert(!rates().includes(1000 / 300));
  for (const [model, hz, fw] of [['pico1', 25e6, picoInfo()], ['pico2', 30e6, picoInfo(7, 'PXP2-TEST')]] as const) {
    session.firmware = fw;
    session.activeTransport!.clockHz = 10e6;
    assert(!rates().includes(4));
    session.activeTransport!.clockHz = hz;
    for (const khz of [200, 250, 300]) {
      const us = 1000 / khz;
      assert(rates().includes(us));
      const capture = new PicoCapture(model, hz, 0, single, us);
      assert.deepEqual([...capture.payload.slice(13)], [4, 4, khz === 300 ? 1 : khz - 100]);
      const interval = Math.round(hz * 5 / 1000 / khz);
      const block = constantPicoLanes(interval, [0xfedcba98], 4);
      const batch = capture.decode(block, false)!;
      assert.equal(batch.records[1]!.ticks, interval - 2);
      assert.equal(hex(batch.records[255]!.data), '98badcfe');
      assert.equal(capture.fallback(), undefined);
    }
    assert.throws(() => new PicoCapture(model, hz, 0, single, 4, 2060), /limit/);
  }
});

test('Pico banked compressed lanes return in request order and every reconstructed lane must pass CRC', () => {
  const regions = [{ addr: 0x2000000c, bytes: 4 }, { addr: 0x20000000, bytes: 8 }];
  const capture = new PicoCapture('pico1', 25e6, 0, regions, 10);
  assert.equal(hex(capture.payload.slice(13)), '030b0a');
  const bytes = constantPicoLanes(1250, [0x11, 0x22, 0x33], 11);
  for (const lane of [0, 1, 2]) {
    const bad = Buffer.from(bytes);
    bad[145 + lane * 10] = 0;
    assert.throws(() => capture.decode(bad, false), /CRC/);
  }
  const batch = capture.decode(bytes, false)!;
  assert.equal(hex(batch.records[255]!.data), '330000001100000022000000');
  assert.equal(batch.records[1]!.ticks, 1248);
  assert.throws(() => new PicoCapture('pico1', 25e6, 0, [{ addr: 0x20000000, bytes: 16 }], 5));
});

test('Only explicit unsupported opcode before any samples retries Pico at the same rate on 0x07', async () => {
  const { client, sent, errors } = mockCortexSession();
  client.getSession()!.firmware = picoInfo();
  client.getSession()!.activeTransport!.clockHz = 25e6;
  await client.startPeriodicSampling([{ addr: 0x20000000, bytes: 16 }], 40, 16, true);
  assert.equal(sent[0]!.opcode, 0x10);
  client.receive({ ...sent[0]!, flags: ProbeXFlags.RESP_ERROR, aux: ProbeXStatus.UNSUPPORTED_OPCODE });
  assert.equal(sent[1]!.opcode, 7);
  assert.notEqual(sent[0]!.tag, sent[1]!.tag);
  assert.equal(Buffer.from(sent[1]!.payload).readUInt32LE(13), 40);
  client.receive({ ...sent[1]!, flags: ProbeXFlags.RESP_ERROR, aux: ProbeXStatus.UNSUPPORTED_OPCODE });
  assert.equal(sent.length, 2);
  assert.equal(errors.length, 1);
  await client.startPeriodicSampling([{ addr: 0x20000000, bytes: 4 }], 10, 16, true);
  const last = sent[2]!;
  client.receive({ ...last, flags: ProbeXFlags.STREAM_MORE, payload: constantPicoLanes(1250, [1], 1) });
  client.receive({ ...last, flags: ProbeXFlags.RESP_ERROR, aux: ProbeXStatus.UNSUPPORTED_OPCODE });
  assert.equal(sent.length, 3);
  assert.equal(errors.length, 2);
});

test('Cortex core switch resumes only a temporarily halted outgoing core', async () => {
  for (const halted of [false, true]) {
    const { client, sent, reply } = mockCortexSession();
    const calls: string[] = [];
    let stopped = halted;
    Object.assign(client, {
      pollTargetHalted: async () => ({ halted: stopped, dfsr: 1 }),
      halt: async () => { stopped = true; calls.push('halt'); },
      clearCortexDebugPoints: async () => calls.push('clear'),
      resume: async () => { stopped = false; calls.push('resume'); },
    });
    const selecting = client.selectTargetCore(3, true);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(calls, halted ? ['clear'] : ['halt', 'clear', 'resume']);
    reply(sent[0]!, Uint8Array.of(1, 0, 0, 0));
    await selecting;
    assert.equal(client.getActiveCoreIndex(), 3);
  }
});

for (const kind of ['apv1', 'apv2'] as const) {
  test(`${kind} releases only an inspection halt and drains the script even on resume error`, async () => {
    for (const mode of ['normal', 'prehalted', 'manual', 'breakpoint', 'reset', 'step', 'unknown', 'failed']) {
      const { client, sent } = mockCortexSession();
      const calls: string[] = [];
      client.bindWebPort(kind, calls);
      let halted = mode === 'prehalted';
      let dfsr: number | undefined = mode === 'unknown' ? undefined : 1;
      const command = async (action: string) => {
        calls.push(action);
        if (action === 'halt') halted = true;
        if (action === 'resume') {
          if (mode === 'failed') throw Error('resume ACK lost');
          halted = false;
        }
        return { halted, dfsr, dhcsr: halted ? 1 << 17 : 0, pc: 256 };
      };
      Object.assign(client, {
        webArmCommand: (action: number) => command(['', 'status', 'halt', 'resume'][action]!),
      });
      Object.assign(Reflect.get(client, 'webScript'), { debug: command });
      await client.haltForInspection();
      if (mode === 'manual') await client.halt();
      if (mode === 'breakpoint') dfsr = 2;
      if (mode === 'step') await client.step();
      if (mode === 'reset') await client.resetHalt();
      if (mode === 'failed') await assert.rejects(client.close(), /resume ACK lost/);
      else await client.close();
      assert.equal(calls.filter(op => op === 'resume').length, ['normal', 'failed'].includes(mode) ? 1 : 0, mode);
      assert.equal(calls.at(-1), 'disconnect', mode);
      assert.equal(halted, mode !== 'normal', mode);
      if (mode === 'normal') assert.ok(calls.indexOf('clear_breakpoints') < calls.indexOf('resume'));
      assert.equal(sent.length, 0);
    }
  });
}

test('automatic halt restoration stays with the outgoing AP and is consumed once', async () => {
  const { client, sent, reply } = mockCortexSession();
  const calls: string[] = [];
  let halted = false;
  Object.assign(client, {
    webArmCommand: async (action: number) => {
      if (action === 2) halted = true;
      if (action === 3) { calls.push('resume ' + client.getActiveCoreIndex()); halted = false; }
      return { dhcsr: halted ? 1 << 17 : 0, dfsr: 1 };
    },
    clearCortexDebugPoints: async () => calls.push('clear ' + client.getActiveCoreIndex()),
  });
  await client.haltForInspection();
  const selecting = client.selectTargetCore(3);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['clear 0', 'resume 0']);
  reply(sent[0]!, Uint8Array.of(1, 0, 0, 0));
  await selecting;
  const release = client.releaseTransport();
  await new Promise(resolve => setImmediate(resolve));
  reply(sent[1]!);
  await release;
  assert.deepEqual(calls, ['clear 0', 'resume 0', 'clear 3']);
});

test('Desktop checks the stop cause again before restoring a Cortex core', async () => {
  for (const dfsr of [1, 2, 4, 8, 16]) {
    const { client } = mockCortexSession();
    const actions: string[] = [];
    let halted = false;
    let cause = 1;
    Object.assign(client, {
      desktopCortexDebug: async (action: string) => {
        actions.push(action);
        if (action === 'halt') halted = true;
        if (action === 'resume') halted = false;
        return { halted, dfsr: cause, pc: 256 };
      },
    });
    await client.haltForInspection();
    cause = dfsr;
    await client['restoreInspectionHalt']();
    await client['restoreInspectionHalt']();
    assert.equal(actions.filter(action => action === 'resume').length, dfsr === 1 ? 1 : 0);
  }
});

for (const kind of ['apv1', 'apv2'] as const) {
  test(kind + ' does not publish a script AP until its first status succeeds', async () => {
    for (const rollbackFails of [false, true]) {
      const { client, sent } = mockCortexSession();
      const calls: string[] = [];
      client.bindWebPort(kind, calls);
      const active = client.getSession()!.activeTransport!;
      Object.assign(active, { idcodeOrDpidr: 0x2ba01477 });
      const status = (ap: number) => {
        calls.push('status ' + ap);
        assert.equal(client.getActiveCoreIndex(), 0);
        if (ap === 3) throw Error('DHCSR IoFault ACK 0x07');
        if (rollbackFails) throw Error('AP0 WAIT');
        return { halted: false, dhcsr: 0, dfsr: 0 };
      };
      Object.assign(client, {
        scriptAttach: async (_kind: number, _hz: number, ap: number) => {
          calls.push('attach ' + ap);
          client.bindWebPort(kind, calls);
          Object.assign(Reflect.get(client, 'webScript'), {
            debug: async (op: string, selected: number) => {
              assert.equal(op, 'status');
              return status(selected);
            },
          });
          return active.idcodeOrDpidr;
        },
        webArmCommand: async (action: number, _arg: number, _desc: number, ap: number) => {
          assert.equal(action, 1);
          return status(ap);
        },
      });
      await assert.rejects(client.selectTargetCore(3), rollbackFails ? /ACK 0x07.*AP0 WAIT.*reconnect/ : /ACK 0x07/);
      assert.deepEqual(calls, ['clear_breakpoints', 'disconnect', 'attach 3', 'status 3',
        'disconnect', 'attach 0', 'status 0']);
      assert.equal(client.getActiveCoreIndex(), 0);
      assert.equal(!!client.getSession()?.reconnectRequired, rollbackFails);
      assert.equal(sent.length, 0);
    }
  });
}

test('failed target entry reports both the first status fault and the failed view cleanup', async () => {
  const { client, sent } = mockCortexSession();
  const calls: string[] = [];
  client.bindWebPort('apv2', calls);
  Object.assign(Reflect.get(client, 'webScript'), {
    run: async (request: {action: string}) => { calls.push(request.action); throw Error('CSW WAIT'); },
  });
  const failure = await client.failTargetEntry(Error('DHCSR ACK 0x07'));
  assert.match(failure.message, /DHCSR ACK 0x07.*CSW WAIT/);
  assert.equal(client.getSession()?.reconnectRequired, true);
  await assert.rejects(client.close(), /CSW WAIT/);
  assert.deepEqual(calls, ['disconnect']);
  assert.equal(sent.length, 0);
});

test('WebUSB APSEL verifies the requested core and rolls back on a rejected snapshot', async () => {
  const { client, sent, reply } = mockCortexSession();
  const failure = assert.rejects(client.selectTargetCore(3, false, true));
  for (const [i, ap] of [3, 0].entries()) {
    await new Promise(resolve => setImmediate(resolve));
    const select = sent[2 * i]!;
    assert.equal(select.opcode, ProbeXArmOp.TRANSFER_SWD);
    assert.equal(select.payload[11], ap);
    reply(select, Uint8Array.of(1, 0, 0, 0));
    await new Promise(resolve => setImmediate(resolve));
    const snapshot = sent[2 * i + 1]!;
    assert.equal(snapshot.opcode, ProbeXArmOp.NATIVE_DEBUG);
    assert.equal(snapshot.payload[0], 1);
    assert.equal(snapshot.payload[1], ap);
    assert.equal(client.getActiveCoreIndex(), 0);
    const receipt = new Uint8Array(32);
    receipt[0] = 1;
    receipt[3] = i === 0 ? 0 : 4;
    reply(snapshot, receipt);
  }
  await failure;
  assert.equal(sent.length, 4);
  assert.equal(client.getActiveCoreIndex(), 0);
  assert.ok(!client.getSession()?.reconnectRequired);
});

test('a changed debug port blocks rollback to an unrelated target', async () => {
  const { client, sent } = mockCortexSession();
  const calls: string[] = [];
  client.bindWebPort('apv2', calls);
  Object.assign(client, {
    scriptAttach: async (_kind: number, _hz: number, ap: number) => {
      calls.push('attach ' + ap);
      return 0x2ba01477;
    },
  });
  await assert.rejects(client.selectTargetCore(3), /debug port changed/);
  assert.deepEqual(calls, ['clear_breakpoints', 'disconnect', 'attach 3']);
  assert.equal(client.getSession()?.reconnectRequired, true);
  assert.equal(sent.length, 0);
});

test('native groups retain only confirmed handles on the original component', async () => {
  const { client } = mockCortexSession();
  let requests = 0;
  Object.assign(client, { desktopCortexDebug: async (action: string, args: { apv2Base: number; pointOp: { InstallGroup: { count: number; addresses: number[] } } }) => {
    requests++;
    assert.equal(action, 'native_point');
    assert.equal(args.apv2Base, 0x100004000);
    assert.equal(args.pointOp.InstallGroup.count, 3);
    assert.deepEqual(args.pointOp.InstallGroup.addresses.slice(0, 3), [0, 2, 4]);
    return { primary: 5, cleanup: 5, token: 42, installed: 2 };
  } });
  await assert.rejects(client.armNativeGroup([2, 2]));
  await assert.rejects(client.armNativeGroup([3]));
  assert.deepEqual((await client.armNativeGroup([0, 2, 4], 0x100004000)).handles, [42, 43]);
  assert.equal(requests, 1);
});

test('RTT and paced SWD preserve APSEL and encode a zero or 52-bit APv2 route', () => {
  const rtt = { ctrlAddr: 0x20000000, clockHz: 10000000, limit: 3, ap: 1, channel: 2,
    isDown: true, downData: Uint8Array.of(1, 2, 3) };
  assert.deepEqual([...buildArmRttPayload(rtt).slice(10)], [1, 0x82, 1, 2, 3]);
  for (const apv2Base of [0, 0x4000, 0x123456789a000]) {
    const payload = buildArmRttPayload({ ...rtt, apv2Base });
    assert.deepEqual([...payload.slice(10, 12)], [0, 0xc2]);
    assert.equal(new DataView(payload.buffer).getBigUint64(12, true), BigInt(apv2Base));
    assert.deepEqual(payload.slice(20), rtt.downData);
    const sample = buildArmStrictDumpPayload({ apv2Base, ap: 1, clockHz: 30000000, samples: 128,
      periodUs: 5, samplesPerFrame: 0, regions: [{ addr: 0x20001000, bytes: 4 }] });
    assert.equal(sample[4], 0);
    assert.equal(new DataView(sample.buffer).getBigUint64(19, true), BigInt(apv2Base));
  }
  assert.throws(() => buildArmRttPayload({ ...rtt, apv2Base: 1 }));
});

test('SWD APv2 RTT negotiates once for both directions and never substitutes APSEL', async () => {
  const tick = () => new Promise<void>(resolve => setImmediate(resolve));
  for (const flags of [undefined, 3, 0x23]) {
    const { client, sent, reply } = mockCortexSession();
    client.getSession()!.activeTransport!.idcodeOrDpidr = 0x3000;
    client.armMonitorBase = async () => 0x123400004000;
    const up = client.pollRttUp(0x20000100, 3);
    await tick();
    assert.equal(sent[0]!.opcode, ProbeXArmOp.GET_DFP_CAPS);
    assert.deepEqual(sent[0]!.payload, Uint8Array.of(2));
    if (flags === undefined)
      client.receive({ ...sent[0]!, flags: ProbeXFlags.RESP_ERROR, aux: ProbeXStatus.LENGTH_MISMATCH });
    else reply(sent[0]!, Uint8Array.of(2, 16, flags, 0, 0, 128, 0, 0, 32, 78, 0, 0));
    if (flags !== 0x23) {
      await assert.rejects(up, /APv2 RTT/);
      await assert.rejects(client.writeRttDown(0x20000100, 'a'), /APv2 RTT/);
      assert.equal(sent.length, 1);
      continue;
    }
    await tick();
    const base = [0, 64, 0, 0, 52, 18, 0, 0];
    assert.deepEqual([...sent[1]!.payload.slice(10)], [0, 0x43, ...base]);
    const receipt = new Uint8Array(12);
    receipt[0] = 1;
    reply(sent[1]!, Uint8Array.of(...receipt, 65));
    assert.equal(await up, 'A');
    const down = client.writeRttDown(0x20000100, 'B', 3, true);
    await tick();
    assert.deepEqual([...sent[2]!.payload.slice(10)], [0, 0xc3, ...base, 66]);
    reply(sent[2]!, receipt);
    await down;
    assert.equal(sent.length, 3);
  }
});
