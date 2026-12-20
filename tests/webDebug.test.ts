// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {buildCortexM4DemoElf, buildRiscvRv32gcbDemoElf} from './fixtures/demoFirmwareBuilder';
import {parseElfBinary} from '../src/engine/elfParser';
import {webIndex} from '../src/engine/webDebug';

for (const fixture of [buildCortexM4DemoElf, buildRiscvRv32gcbDemoElf]) {
  test('shared WebAssembly debug image ' + fixture.name, async () => {
    const elf = fixture();
    assert.equal(await webIndex(elf.rawBytes), undefined); // no Worker in Node
    const {instance} = await WebAssembly.instantiate(readFileSync('public/probex-debug.wasm'));
    const api = instance.exports as unknown as {
      memory:WebAssembly.Memory; reserve_input(n:number):number; output():number;
      index():number; plan():number; unwind():number; evaluate():number;
    };
    const run = (op:'index'|'plan'|'unwind'|'evaluate', value:unknown) => {
      const data = value instanceof Uint8Array ? value : new TextEncoder().encode(JSON.stringify(value));
      const offset = api.reserve_input(data.length);
      new Uint8Array(api.memory.buffer, offset, data.length).set(data);
      const n = api[op]();
      if (!n) return undefined;
      return JSON.parse(new TextDecoder().decode(new Uint8Array(api.memory.buffer, api.output(), n)));
    };
    assert.equal(run('index',Uint8Array.of(1,2)), undefined);
    const debug = run('index',elf.rawBytes);
    assert.ok(debug);
    const parsed = parseElfBinary(elf.rawBytes, elf.fileName, {debug:{...debug,id:-1}});
    assert.equal(parsed.nativeImageId, undefined);
    assert.equal(parsed.wasmImageId,-1);
    const pc = elf.instructions[0]!.address;
    assert.ok(Array.isArray(run('plan',{pc}).line));
    const regs = Array(32).fill(0);
    assert.equal(run('unwind',{contexts:[{pc,regs,stack:[]} ]})[0].pc,pc);
    assert.equal(run('evaluate',{expr:'5 + 6', regs, memory:[]}).value,11);
  });
}
