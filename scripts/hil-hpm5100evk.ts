// SPDX-License-Identifier: BSD-3-Clause
// RAM-only hardware regression for ProbeX OB + HPM5100EVK (no Flash writes).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { parseElfBinary } from '../src/engine/elfParser';
import { extractElfFlashSegments, type FlashSegment } from '../src/engine/flashProgrammer';
import { checkBytes, checkHpmTarget, hpmImageKind, loadHpmRam } from '../src/engine/hpmXpiLoader';
import { ProbeXSessionClient } from '../src/engine/probexClient';
import { ProbeXDebugTransportKind } from '../src/engine/probexProtocol';
import { ObUsb } from './probex-ob';

const root = path.resolve(import.meta.dirname, '..');
const { values } = parseArgs({ options: {
  probe: { type: 'string' },
  elf: { type: 'string', default: 'build/hpm5100evk/ram/output/demo.elf' },
  clock: { type: 'string', default: '10000000' },
  'no-build': { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} });
if (values.help) {
  console.log(`Usage: npm run hil:ob -- --probe PXOB-<serial> [--elf <ram.elf>] [--clock <hz>]

Runs a RAM-only HPM5100EVK regression through ProbeX OB: firmware clock discovery,
JTAG attach, RAM ELF download/verify, breakpoint at main, single-step, DLM USB
boundary write/restore, x5 restore, then resets the target. Never writes Flash.`);
  process.exit(0);
}
const serial = values.probe ?? '';
if (!/^PXOB-[a-zA-Z0-9]+$/.test(serial)) throw new Error('Specify --probe PXOB-<serial>');
const jtagHz = Number(values.clock);
if (!Number.isSafeInteger(jtagHz) || jtagHz <= 0) throw new Error('Expected an integer --clock in Hz');
const elfPath = path.resolve(root, values.elf);
const hex = (n: number) => '0x' + (n >>> 0).toString(16).padStart(8, '0');
const outDir = path.join(root, 'build/hil-hpm5100evk', new Date().toISOString().replaceAll(/[:.]/g, '-'));
mkdirSync(outDir, { recursive: true });

if (!values['no-build']) {
  execFileSync('cargo', ['build', '--locked', '--manifest-path', 'src-tauri/Cargo.toml', '--example', 'probex_ob'], {
    cwd: root, stdio: 'inherit',
  });
}

const results: { name: string; ok: boolean; ms: number; detail: unknown }[] = [];
async function stage<T>(name: string, fn: () => Promise<T>): Promise<T | undefined> {
  const start = Date.now();
  try {
    const detail = await fn();
    results.push({ name, ok: true, ms: Date.now() - start, detail });
    console.log('PASS', name, `(${Date.now() - start} ms)`, JSON.stringify(detail));
    return detail;
  } catch (error) {
    results.push({ name, ok: false, ms: Date.now() - start, detail: String(error) });
    console.log('FAIL', name, `(${Date.now() - start} ms)`, String(error));
    return undefined;
  }
}

const usb = new ObUsb(serial);
const client = new ProbeXSessionClient(usb, {
  targetChipId: () => 'hpm5100evk',
  onDisconnected: (reason) => console.error('[disconnected]', reason),
  onWireLog() {},
  onSessionUpdate() {},
  onPeriodicBatch() {},
  onMetricsDelta() {},
});
client.setWireLoggingEnabled(false);

let resetNeeded = false;
let elfSha256 = '';
let savedDlm: Uint8Array | undefined;
let savedX5: number | undefined;
const dlmAddr = 0x0021fc00;

try {
  await stage('ProbeX OB discovery and firmware-declared transport clocks', async () => {
    const sess = await client.connectAndDiscover();
    assert.match(sess.deviceLabel, /ProbeX OB/i);
    assert(usb.label.includes(serial));
    const jtag = sess.transports.find((t) => t.kind === ProbeXDebugTransportKind.RiscvJtag);
    assert(jtag?.available, 'firmware reports JTAG available');
    assert(jtag.supportedFrequenciesHz.includes(jtagHz), `firmware lists ${jtagHz} Hz: ${jtag.supportedFrequenciesHz.join(', ')}`);
    return { label: usb.label, firmware: sess.firmware, jtagFreqs: jtag.supportedFrequenciesHz };
  });

  const attached = await stage('Attach RISC-V JTAG at firmware-supported clock', async () => {
    const active = await client.attachTransport(ProbeXDebugTransportKind.RiscvJtag, jtagHz);
    assert.equal(active.clockHz, jtagHz);
    assert.equal(active.idcodeOrDpidr >>> 0, 0x1000563d);
    checkHpmTarget(client);
    return { transport: active.name, clockHz: active.clockHz, idcode: hex(active.idcodeOrDpidr) };
  });

  const bytes = new Uint8Array(readFileSync(elfPath));
  elfSha256 = createHash('sha256').update(bytes).digest('hex');
  const elf = parseElfBinary(bytes, path.basename(elfPath));
  const segments: FlashSegment[] = extractElfFlashSegments(elf, 'hpm5100evk');
  const main = elf.symbols.find((s) => s.name === 'main' && s.type === 'FUNC')?.value;
  assert(main !== undefined, 'main symbol');
  assert.equal(elf.header.machine, 243);
  assert.equal(elf.header.elfClass, 32);
  assert.equal(hpmImageKind(segments, 'hpm5100evk'), 'ram');
  assert(elf.header.entryPoint === 0 && segments.some((s) => s.address <= main && main < s.address + s.data.length), 'RAM layout');
  console.log('ELF', elfPath, 'segments', segments.length, 'entry', hex(elf.header.entryPoint), 'main', hex(main));

  if (attached) {
    await stage('RAM ELF download, verification and entry PC', async () => {
      resetNeeded = true;
      await loadHpmRam(client, segments, elf.header.entryPoint);
      const regs = await client.readCoreRegisters();
      assert.equal(regs.pc, elf.header.entryPoint);
      assert.equal(regs.x0, 0);
      assert.equal(Object.keys(regs).length, 33);
      const first = segments[0]!;
      const len = Math.min(256, first.data.length);
      checkBytes(first.data.subarray(0, len), await client.readSba(first.address, len), first.address);
      return {
        segments: segments.map((s) => [hex(s.address), s.data.length]),
        entry: hex(regs.pc!),
        registers: Object.keys(regs).length,
        verifiedSbaBytes: len,
      };
    });

    await stage('Hardware breakpoint at main, resume, trigger halt and single-step', async () => {
      await client.installBreakpoint(main);
      try {
        await client.resume();
        const end = Date.now() + 5000;
        let stop = await client.pollTargetHalted();
        while (!stop.halted && Date.now() < end) {
          await delay(10);
          stop = await client.pollTargetHalted();
        }
        assert(stop.halted, 'target halted at main');
        assert.equal(stop.pc, main, `PC at main, got ${hex(stop.pc ?? 0)}`);
        const [dcsr] = await client.readRv32Registers([0x7b0]);
        assert.equal((dcsr! >>> 6) & 7, 2, 'breakpoint trigger stop cause');
        const step = await client.step();
        assert(step.pc !== undefined && step.pc !== main, 'step moved PC');
        const [after] = await client.readRv32Registers([0x7b0]);
        assert.equal((after! >>> 6) & 7, 4, 'single-step cause');
        assert.equal((await client.readCoreRegisters()).pc, step.pc);
        return {
          main: hex(main),
          stopPc: hex(stop.pc ?? 0),
          dcsrTrigger: hex(dcsr!),
          stepPc: hex(step.pc!),
          dcsrStep: hex(after!),
        };
      } finally {
        await client.removeBreakpoint();
        assert.equal(client.hasRvTriggers(), false, 'trigger removed');
      }
    });

    await stage('DLM write/readback at USB ZLP boundary and x5 restore', async () => {
      savedDlm = await client.readMemory(dlmAddr, 492);
      const [x5] = await client.readRv32Registers([0x1005]);
      savedX5 = x5;
      try {
        const pattern = new Uint8Array(randomBytes(492));
        await client.writeMemory(dlmAddr, pattern);
        checkBytes(pattern, await client.readMemory(dlmAddr, pattern.length), dlmAddr);
        const patch = Uint8Array.of(0x5a, 0xa5, 0x12);
        await client.writeMemory(dlmAddr + 1, patch);
        pattern.set(patch, 1);
        checkBytes(pattern, await client.readMemory(dlmAddr, pattern.length), dlmAddr);
        await client.writeCoreRegister('x5', 0x5a1234ab);
        assert.equal((await client.readCoreRegisters()).x5, 0x5a1234ab);
      } finally {
        if (savedX5 !== undefined) await client.writeCoreRegister('x5', savedX5);
        if (savedDlm) await client.writeMemory(dlmAddr, savedDlm);
        if (savedDlm) checkBytes(savedDlm, await client.readMemory(dlmAddr, savedDlm.length), dlmAddr);
        if (savedX5 !== undefined) assert.equal((await client.readCoreRegisters()).x5, savedX5);
        savedDlm = undefined;
        savedX5 = undefined;
      }
      return { address: hex(dlmAddr), bytes: 492, restored: true };
    });

    await stage('Reset to original target boot and release', async () => {
      resetNeeded = false;
      await client.resetRv32System(false);
      const stop = await client.pollTargetHalted();
      assert.equal(stop.halted, false, 'target running after reset');
      return 'running';
    });
  }
} finally {
  try {
    if (savedDlm) await client.writeMemory(dlmAddr, savedDlm).catch(() => undefined);
    if (savedX5 !== undefined) await client.writeCoreRegister('x5', savedX5).catch(() => undefined);
    if (resetNeeded) await client.resetRv32System(false).catch((e) => console.error('cleanup reset failed', e));
  } finally {
    await client.close().catch(() => undefined);
    writeFileSync(path.join(outDir, 'report.json'), JSON.stringify({
      started: new Date().toISOString(), serial, elfPath, elfSha256, jtagHz, results,
    }, null, 2));
    console.log('report:', path.join(outDir, 'report.json'));
    const failed = results.filter((r) => !r.ok);
    if (failed.length) {
      console.error(`FAILED ${failed.length}/${results.length} stage(s)`);
      process.exitCode = 1;
    } else {
      console.log(`PASS ${results.length}/${results.length} stages`);
    }
  }
}
