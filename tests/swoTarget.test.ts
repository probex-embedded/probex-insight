// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ProbeXFlags, ProbeXResponseError, ProbeXStatus } from '../src/engine/protocol/frame';
import { captureSwo, SwoOwnershipError, SwoRestoreError, type SwoSink } from '../src/engine/protocol/swo';
import { BUILTIN_CORTEX, registerImportedCortexTarget } from '../src/engine/cortexPackRegistry';
import { canConfigureSwoTarget, SwoTarget } from '../src/engine/swoTarget';

const DEMCR = 0xe000edfc, TRCENA = 1 << 24, DBG_CR = 0xe0042004;
const ACPR = 0xe0040010, SPPR = 0xe00400f0, FFCR = 0xe0040304;
const TER = 0xe0000e00, TCR = 0xe0000e80;
const DHCSR = 0xe000edf0, UID = 0x1ffff7e8, BUSY = 1 << 23;
const baud = 2_000_000, clock = 72_000_000, caps = { max_baud: 8_000_000 };

test('only explicitly supported F103ZE profiles on AP0 offer target writes', () => {
  const profile = (pack: string, ap = 0, name = 'STM32F103ZE') => registerImportedCortexTarget(pack, {
    vendor: 'STMicroelectronics', family: 'STM32F1', name, core: 'Cortex-M3', processor: 'CM3', ap, jtagDebug: true,
    coreProfile: {
      name: 'Cortex-M3', architecture: 'armv7-m', trustZone: 'no', fpu: 'no',
      dsp: 'no', helium: 'no', cache: 'no', dataWatchpoints: 'full', cpuidPart: 0xc23,
    },
    banks: [{ name: 'Main', start: 0x08000000, size: 524288, default: true }],
    hasScript: false, hasDfpFlash: true,
  }, 'disabled').id;
  assert.ok(canConfigureSwoTarget('stm32f103zet6'));
  assert.ok(canConfigureSwoTarget(profile(BUILTIN_CORTEX)));
  for (const id of ['rp2350', 'stm32f103', profile('a'.repeat(64)), profile(BUILTIN_CORTEX, 1),
    profile(BUILTIN_CORTEX, 0, 'STM32F103RE')]) assert.equal(canConfigureSwoTarget(id), false);
});

// One STM32F103ZE on SWD. Use the shipped Rust planner and restoration code.
function fixture(demcr = 0) {
  const words = new Map([
    [0xe000ed00, 0x411fc231], [0xe0042000, 0x10016414], [0x1ffff7e0, 512],
    [0x1ffff7e8, 1], [0x1ffff7ec, 2], [0x1ffff7f0, 3], [0x40021004, 0],
    [DEMCR, demcr], [DBG_CR, 0], [0xe0040fc8, 0x800], [0xe0000fb4, 0],
    [ACPR, 0], [SPPR, 1], [FFCR, 0x102], [TER, 0], [TCR, 0],
  ]);
  const before = new Map(words);
  const writes: number[] = [], ops: number[] = [];
  const state = {
    current: true, shared: false, rejectStart: false, loseRelease: false, actual: baud,
    onWrite: (_addr: number, _value: number) => {},
    onRead: (_addr: number) => {},
    onReply: (_op: number, _reply: Uint8Array) => {},
  };
  const target = new SwoTarget({
    current: () => state.current,
    traceInUse: () => state.shared,
    async read(addr) {
      if (addr >= 0xe0040000 && addr < 0xe0041000)
        assert.ok(words.get(DEMCR)! & TRCENA, 'TPIU reads require TRCENA');
      state.onRead(addr);
      return words.get(addr) ?? 0;
    },
    async write(addr, value) {
      writes.push(addr);
      assert.ok(ops.includes(1) && !atRelease, 'target writes require an active receiver');
      words.set(addr, value);
      state.onWrite(addr, value);
    },
  });
  let delivered = false;
  let atRelease: Map<number, number> | undefined;
  async function exchange(request: Uint8Array) {
    const op = request[0]!;
    ops.push(op);
    if (op === 1 && state.rejectStart) {
      throw new ProbeXResponseError({
        tunnelId: 3, opcode: 0x11, tag: 1, flags: ProbeXFlags.RESP_ERROR,
        aux: ProbeXStatus.RESOURCE_CONFLICT, payload: new Uint8Array(),
      });
    }
    if (op === 5) atRelease = new Map(words);
    if (op === 5 && state.loseRelease) throw Error('lost release ACK');
    const reply = new Uint8Array(op === 2 ? 26 : 24);
    reply.set([1, op, 0, op === 0 || op === 5 ? 0 : op === 4 ? 2 : 1]);
    const view = new DataView(reply.buffer);
    [7, op === 0 ? caps.max_baud : state.actual, delivered ? 2 : 0, 0, 8192]
      .forEach((word, i) => view.setUint32(4 + i * 4, word, true));
    if (op === 2) {
      reply.set([1, 65], 24);
      delivered = true;
    }
    state.onReply(op, reply);
    return reply;
  }
  return {
    words, before, writes, ops, state, target,
    preview: () => target.preview(baud, clock, caps),
    capture: (sink?: SwoSink) => captureSwo(exchange, baud, 0, () => delivered, sink, target),
    restored(expected = before) {
      assert.deepEqual(atRelease, expected, 'target state at RELEASE');
      assert.deepEqual(words, expected, 'final target state');
    },
  };
}

test('SWO target transactions with the shipped Cortex Wasm module', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(readFileSync('public/probex-cortex.wasm')));

  for (const demcr of [0, TRCENA]) {
    await t.test('preview is read-only and cleanup preserves initial DEMCR ' + demcr, async () => {
      const f = fixture(demcr);
      const preview = await f.preview();
      assert.equal(preview.gated, demcr === 0);
      assert.equal(preview.plan.baud.divisor, 36);
      assert.deepEqual(f.writes, []);
      const trace = await f.capture(() => {
        assert.deepEqual([DEMCR, DBG_CR, ACPR, SPPR, FFCR, TER, TCR].map(addr => f.words.get(addr)),
          [TRCENA, 0x20, 35, 2, 0x100, 1, 0x10001]);
      });
      assert.equal(trace.targetRestored, true);
      assert.deepEqual([...trace.data], [1, 65]);
      assert.deepEqual(f.ops, [0, 1, 2, 4, 5]);
      f.restored();
    });
  }

  await t.test('START rejection or mismatched receiver baud leaves the target untouched', async () => {
    for (const rejected of [true, false]) {
      const f = fixture();
      await f.preview();
      f.state.rejectStart = rejected;
      f.state.actual = 1_000_000;
      await assert.rejects(f.capture());
      assert.deepEqual(f.ops, rejected ? [0, 1] : [0, 1, 5]);
      assert.deepEqual(f.writes, []);
    }
  });

  await t.test('STOP and frozen tail errors release the receiver without replaying the journal', async () => {
    for (const fault of ['stop', 'count', 'offset', 'flags', 'none']) {
      const f = fixture();
      await f.preview();
      let frozen = false;
      f.state.onReply = (op, reply) => {
        if (op === 4) {
          assert.deepEqual(f.words, f.before, 'producer restored before STOP');
          frozen = true;
          reply[16] = fault === 'count' ? 3 : 2;
          if (fault === 'stop') reply[3] = 1;
        } else if (op === 2 && frozen) {
          reply[3] = 2;
          if (fault === 'offset') reply[12] = 0;
          if (fault === 'flags') reply[2] = 1;
        }
      };
      const capture = f.capture();
      if (fault === 'none') assert.deepEqual([...(await capture).data], [1, 65, 1, 65]);
      else await assert.rejects(capture, /(?:discontinuity|drain count|framing).*target restored.*released/i);
      assert.deepEqual(f.ops, fault === 'stop' ? [0, 1, 2, 4, 5] : [0, 1, 2, 4, 2, 5]);
      assert.equal(f.writes.length, 14);
      f.restored();
    }
  });

  await t.test('a different target after preview invalidates consent', async () => {
    const f = fixture();
    await f.preview();
    f.words.set(0x1ffff7e8, 42);
    await assert.rejects(f.capture());
    assert.deepEqual(f.writes, []);
  });

  await t.test('wrong ID, reset, missing UID, reserved protocol and existing owners block preflight', async () => {
    for (const [address, value] of [
      [0xe000ed00, 0x410fc241], [0xe0042000, 0x13090414], [0x1ffff7e0, 128], [0xe000edf0, 1 << 25],
      [DBG_CR, 0x20], [SPPR, 3], [0xe0040fc8, 0], [TCR, 1], [TER, 2], [ACPR, 0xffffffff],
      [0x40021004, 0xffffffff], [0x1ffff7e8, 0],
    ] as const) {
      const f = fixture(TRCENA);
      f.words.set(address, value);
      if (address === 0x1ffff7e8) f.words.set(0x1ffff7ec, 0).set(0x1ffff7f0, 0);
      await assert.rejects(f.preview());
      assert.deepEqual(f.writes, []);
    }
  });

  await t.test('clock changes block START or invalidate an active capture without blocking cleanup', async () => {
    const rcc = 0x40021004;
    const first = fixture();
    await first.preview();
    first.words.set(rcc, 4);
    await assert.rejects(first.capture(), /clock changed/);
    assert.deepEqual(first.ops, [0]);
    const f = fixture();
    await f.preview();
    await assert.rejects(f.capture(() => { f.words.set(rcc, 4); }), /clock configuration changed.*target restored/i);
    f.restored(new Map(f.before).set(rcc, 4));
  });

  await t.test('a reset, closed gate or new ITM producer prevents unsafe register replay', async () => {
    for (const [address, value] of [[0xe000edf0, 1 << 25], [DEMCR, 0], [TER, 3], [TCR, 0x10009]] as const) {
      const f = fixture();
      await f.preview();
      let count = 0;
      await assert.rejects(f.capture(() => {
        count = f.writes.length;
        f.words.set(address, value);
      }), /target restore failed/);
      assert.ok(count > 0);
      assert.equal(f.writes.length, count);
      assert.equal(f.ops.at(-1), 5);
    }
  });

  await t.test('simultaneous sink, restore and release failures remain diagnosable', async () => {
    const f = fixture();
    await f.preview();
    f.state.loseRelease = true;
    await assert.rejects(f.capture(() => {
      f.words.set(ACPR, 17);
      throw Error('sink failed');
    }), (error: Error) => {
      assert.match(error.message, /sink failed.*target restore failed.*ACPR.*RELEASE unconfirmed/);
      assert.match(error.message, /TRCENA retained.*lost release ACK/);
      assert.ok(error instanceof SwoOwnershipError);
      assert.ok(error.cause instanceof AggregateError);
      assert.equal(error.cause.errors.length, 3);
      return true;
    });
    assert.deepEqual(f.ops, [0, 1, 2, 5]);
  });

  await t.test('hostile sink error formatting and empty rejections cannot hide failures or skip RELEASE', async () => {
    const f = fixture();
    await f.preview();
    const sinkError = Object.create(null);
    f.state.loseRelease = true;
    f.state.onWrite = (address, value) => {
      if (address === TER && value === 0) throw undefined;
    };
    await assert.rejects(f.capture(() => { throw sinkError; }), (error: Error) => {
      assert.ok(error instanceof SwoOwnershipError);
      assert.match(error.message, /Unprintable SWO error.*restore failed.*lost release ACK/);
      assert.ok(error.cause instanceof AggregateError);
      assert.equal(error.cause.errors.length, 3);
      assert.equal(error.cause.errors[0], sinkError);
      assert.equal(error.cause.errors[1], undefined);
      return true;
    });
    assert.deepEqual(f.ops, [0, 1, 2, 5]);
  });

  await t.test('a lost reset status response permanently invalidates the journal', async () => {
    for (const duringSetup of [false, true]) {
      const f = fixture();
      await f.preview();
      let count = 0, reads = 0;
      f.state.onRead = address => {
        const armed = duringSetup ? f.writes.length > 0 : f.ops.includes(2);
        if (address === DHCSR && armed && ++reads === 1) {
          count = f.writes.length;
          throw Error('lost DHCSR reply');
        }
      };
      await assert.rejects(f.capture(), (error: Error) => {
        assert.ok(error instanceof SwoRestoreError);
        assert.match(error.message, /lost DHCSR reply.*restore failed.*TRCENA state unconfirmed/);
        return true;
      });
      await assert.rejects(f.target.restore(), /lost DHCSR reply/);
      assert.equal(reads, 1);
      assert.ok(count > 0);
      assert.equal(f.writes.length, count);
      assert.equal(f.ops.at(-1), 5);
    }
  });

  await t.test('a transient UID mismatch blocks recovery even after the original chip returns', async () => {
    const f = fixture();
    await f.preview();
    let count = 0;
    f.state.onRead = address => {
      if (address === UID + 4) f.words.set(UID, 1);
    };
    await assert.rejects(f.capture(() => {
      count = f.writes.length;
      f.words.set(UID, 42);
    }), /identity changed.*restore failed/);
    assert.equal(f.words.get(UID), 1);
    assert.equal(f.writes.length, count);
    assert.deepEqual(f.ops, [0, 1, 2, 5]);
  });

  await t.test('a reset during rollback prevents further writes, including TRCENA', async () => {
    const f = fixture();
    await f.preview();
    f.state.onWrite = (address, value) => {
      if (address === FFCR && value === 0x102) f.words.set(DHCSR, 1 << 25);
    };
    let count = 0;
    await assert.rejects(f.capture(() => { count = f.writes.length; }), /restore failed.*reset detected/i);
    assert.deepEqual(f.writes.slice(count), [TER, TCR, FFCR]);
    assert.equal(f.ops.at(-1), 5);
  });

  await t.test('ITM drain starts after TER and completes before TCR and routing restore', async () => {
    const f = fixture();
    await f.preview();
    let count = 0, busyReads = 0;
    f.state.onRead = address => {
      if (address === TCR && count && !f.words.get(TER) && ++busyReads === 3) f.words.set(TCR, 0x10001);
    };
    const trace = await f.capture(() => {
      count = f.writes.length;
      f.words.set(TCR, 0x10001 | BUSY);
    });
    assert.ok(busyReads >= 3);
    assert.equal(trace.targetRestored, true);
    assert.deepEqual(f.writes.slice(count), [TER, TCR, FFCR, SPPR, ACPR, DBG_CR, DEMCR]);
    f.restored();
  });

  for (const fault of ['TER', 'BUSY', 'TCR', 'conflict', 'producer']) {
    await t.test(fault + ' prevents unverified ITM shutdown from changing downstream registers', async () => {
      const f = fixture();
      await f.preview();
      let count = 0;
      f.state.onWrite = (address, value) => {
        if (address === TER && value === 0) {
          if (fault === 'TER') throw Error('lost TER ACK');
          if (fault === 'producer') f.words.set(TER, 2);
        }
        if (address === TCR && value === 0 && fault === 'TCR') f.words.set(TCR, 0x10001);
      };
      await assert.rejects(f.capture(() => {
        count = f.writes.length;
        if (fault === 'BUSY') f.words.set(TCR, 0x10001 | BUSY);
        if (fault === 'conflict') f.words.set(TCR, 0x20001);
      }), /restore failed.*TRCENA retained/);
      assert.deepEqual(f.writes.slice(count), fault === 'TCR' ? [TER, TCR] : [TER]);
      assert.equal(f.words.get(DEMCR), TRCENA);
      assert.deepEqual(f.ops.filter(op => op === 5), [5]);
    });
  }

  await t.test('a full-word race at writeback skips only the conflicting field and keeps TRCENA', async () => {
    const f = fixture();
    await f.preview();
    let reads = 0, count = 0;
    f.state.onRead = address => {
      if (count && address === FFCR && ++reads === 2) f.words.set(FFCR, 0x104);
    };
    await assert.rejects(f.capture(() => { count = f.writes.length; }), /FFCR changed.*TRCENA retained/);
    assert.deepEqual(f.writes.slice(count), [TER, TCR, SPPR, ACPR, DBG_CR]);
    f.restored(new Map(f.before).set(FFCR, 0x104).set(DEMCR, TRCENA));
  });

  await t.test('a locked ITM behind a closed gate unwinds only the gate', async () => {
    const f = fixture();
    f.words.set(0xe0000fb4, 3);
    await f.preview();
    await assert.rejects(f.capture());
    assert.deepEqual(f.writes, [DEMCR, DEMCR]);
    f.restored(new Map(f.before).set(0xe0000fb4, 3));
  });

  for (const fault of ['write', 'readback', 'sink']) {
    await t.test(fault + ' failure unwinds attempted edits before RELEASE', async () => {
      const f = fixture();
      await f.preview();
      let injected = false;
      const fail = () => {
        if (!injected) {
          injected = true;
          throw Error(fault);
        }
      };
      if (fault === 'write') f.state.onWrite = addr => { if (addr === SPPR) fail(); };
      if (fault === 'readback') f.state.onRead = addr => { if (addr === SPPR && f.words.get(addr) === 2) fail(); };
      await assert.rejects(f.capture(fault === 'sink' ? fail : undefined));
      assert.ok(injected);
      f.restored();
    });
  }

  await t.test('a new trace user and unrelated debug bits survive cleanup', async () => {
    const f = fixture();
    await f.preview();
    const trace = await f.capture(() => {
      f.state.shared = true;
      f.words.set(DBG_CR, f.words.get(DBG_CR)! | 1);
    });
    assert.equal(trace.traceRetained, true);
    f.restored(new Map(f.before).set(DEMCR, TRCENA).set(DBG_CR, 1));
  });

  await t.test('a lost session receives no snapshot writes', async () => {
    const f = fixture();
    await f.preview();
    let count = 0;
    await assert.rejects(f.capture(() => {
      count = f.writes.length;
      f.state.current = false;
    }));
    assert.ok(count > 0);
    assert.equal(f.writes.length, count);
  });

  await t.test('read-clear reset status still invalidates the restore snapshot', async () => {
    const f = fixture();
    await f.preview();
    let reset = false, count = 0;
    f.state.onRead = address => {
      if (address !== 0xe000edf0) return;
      f.words.set(address, reset ? 1 << 25 : 0);
      reset = false;
    };
    await assert.rejects(f.capture(() => {
      count = f.writes.length;
      reset = true;
    }), /reset detected.*restore failed/i);
    assert.equal(f.writes.length, count);
    assert.equal(f.ops.at(-1), 5);
  });

  await t.test('live DWT usage preserves a shared trace gate and reports it', async () => {
    const f = fixture();
    await f.preview();
    const trace = await f.capture(() => { f.words.set(0xe0001000, 1); });
    assert.equal(trace.traceRetained, true);
    f.restored(new Map(f.before).set(DEMCR, TRCENA).set(0xe0001000, 1));
  });

  await t.test('a new DWT consumer between rollback planning and writing retains TRCENA', async () => {
    const f = fixture();
    await f.preview();
    let checks = 0;
    f.state.onRead = address => {
      if (address === 0xe0001000 && ++checks === 2) f.state.shared = true;
    };
    const trace = await f.capture();
    assert.equal(trace.traceRetained, true);
    f.restored(new Map(f.before).set(DEMCR, TRCENA));
  });

  await t.test('an ITM restart after TCR readback prevents routing changes', async () => {
    const f = fixture();
    await f.preview();
    let count = 0;
    f.state.onWrite = (address, value) => {
      if (address === TCR && value === 0) f.words.set(TER, 2);
    };
    await assert.rejects(f.capture(() => { count = f.writes.length; }), /ITM resumed/);
    assert.deepEqual(f.writes.slice(count), [TER, TCR]);
    assert.equal(f.words.get(DEMCR), TRCENA);
    assert.equal(f.ops.at(-1), 5);
  });

  await t.test('external prescaler changes are reported without overwriting them or skipping RELEASE', async () => {
    const f = fixture();
    await f.preview();
    await assert.rejects(f.capture(() => { f.words.set(ACPR, 17); }));
    assert.equal(f.words.get(ACPR), 17);
    assert.equal(f.ops.at(-1), 5);
  });

  await t.test('a failed restore still releases the receiver exactly once', async () => {
    const f = fixture();
    await f.preview();
    let failed = false;
    f.state.onWrite = (addr, value) => {
      if (addr === ACPR && value === 0) {
        failed = true;
        throw Error('lost restore ACK');
      }
    };
    await assert.rejects(f.capture());
    assert.ok(failed);
    assert.deepEqual(f.ops.filter(op => op === 5), [5]);
  });
});
