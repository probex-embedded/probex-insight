// SPDX-License-Identifier: BSD-3-Clause
// Run after rebuilding public/probex-cortex.wasm. The picker test checks parity.
import { readFileSync, writeFileSync } from 'node:fs';
import { buildPickerIndex, pickerCatalog } from '../src/engine/targetPickerCatalog';
import type { CortexCatalogDevice } from '../src/engine/cortexEngine';

const module = new WebAssembly.Module(readFileSync(new URL('../public/probex-cortex.wasm', import.meta.url)));
const unexpected = () => { throw Error('Unexpected operation while reading catalog'); };
let catalog: CortexCatalogDevice[] | undefined;
const { exports } = new WebAssembly.Instance(module, { env: {
  now_ms: () => performance.now(), cancelled: () => 0,
  wait_ms: unexpected, query: unexpected, exchange: unexpected,
  notify(ptr: number, size: number) {
    const memory = exports.memory as WebAssembly.Memory;
    catalog = JSON.parse(new TextDecoder().decode(new Uint8Array(memory.buffer, ptr, size)));
  },
} });
(exports.catalog as () => void)();
if (!Array.isArray(catalog) || !catalog.length) throw Error('Missing Cortex catalog');
const groups = buildPickerIndex(pickerCatalog(catalog));
writeFileSync(new URL('../src/engine/cortexPickerIndex.json', import.meta.url),
  '[\n' + groups.map(group => JSON.stringify(group)).join(',\n') + '\n]\n');
