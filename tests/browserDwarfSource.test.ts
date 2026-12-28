// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  clearBrowserSourceRoots,
  listBrowserSourceRoots,
  readBrowserDwarfSource,
  registerBrowserDirectoryHandle,
  registerBrowserFileList,
  type BrowserDirectoryHandleLike,
  type BrowserFileHandleLike,
} from '../src/engine/browserSourceFs';
import { parseDwarfLineSection } from '../src/engine/dwarfLineParser';
import { deflateSync } from 'node:zlib';
import { parseElfAsync } from '../src/engine/elfAsyncLoader';
import { decompressElfDebugSections } from '../src/engine/elfDecompress';
import { sourceCandidates } from '../src/engine/sourcePaths';
import { dwarfSourceAccess } from '../src/engine/workspaceFiles';

test('desktop source lookup requires its native ELF index, never browser directory access', () => {
  const key = '__TAURI_INTERNALS__';
  const old = Object.getOwnPropertyDescriptor(globalThis, key);
  try {
    Object.defineProperty(globalThis, key, { configurable: true, value: { invoke() {} } });
    assert.equal(dwarfSourceAccess(1), 'native');
    for (const id of [undefined, 0, -1]) assert.equal(dwarfSourceAccess(id), 'missing-index');
    Reflect.deleteProperty(globalThis, key);
    assert.equal(dwarfSourceAccess(), 'browser');
  } finally {
    if (old) Object.defineProperty(globalThis, key, old);
    else Reflect.deleteProperty(globalThis, key);
  }
});

function makeMockDir(name: string, tree: Record<string, unknown>): BrowserDirectoryHandleLike {
  return {
    kind: 'directory',
    name,
    async getDirectoryHandle(child: string): Promise<BrowserDirectoryHandleLike> {
      const next = tree[child];
      if (!next || typeof next !== 'object' || next instanceof File) {
        throw new DOMException('Not found', 'NotFoundError');
      }
      return makeMockDir(child, next as Record<string, unknown>);
    },
    async getFileHandle(child: string): Promise<BrowserFileHandleLike> {
      const next = tree[child];
      if (!(next instanceof File)) {
        throw new DOMException('Not found', 'NotFoundError');
      }
      return {
        kind: 'file',
        name: child,
        async getFile() {
          return next;
        },
      };
    },
  };
}

test('browserSourceFs resolves DWARF paths via File System Access directory handles on demand', async () => {
  clearBrowserSourceRoots();
  const mainFile = new File(['int main(void) { return 0; }\n'], 'main.c', { lastModified: 1700000000000 });
  const boardFile = new File(['#define BOARD_LED 1\n'], 'board.h', { lastModified: 1700000000000 });

  const sdkHandle = makeMockDir('hpm_sdk', {
    samples: {
      segger_rtt: {
        input_echo: {
          src: {
            'main.c': mainFile,
          },
        },
      },
    },
    boards: {
      hpm5100evk: {
        'board.h': boardFile,
      },
    },
  });

  registerBrowserDirectoryHandle(sdkHandle);
  assert.equal(listBrowserSourceRoots().length, 1);

  const original = '/home/builder/repos/hpm_sdk/samples/segger_rtt/input_echo/src/main.c';
  const hit = await readBrowserDwarfSource(original, [original], false);
  assert.ok(hit, 'expected anchored root match inside hpm_sdk');
  assert.equal(hit.name, 'main.c');
  assert.equal(hit.virtualPath, original);
  assert.equal(hit.resolvedPath, 'hpm_sdk/samples/segger_rtt/input_echo/src/main.c');
  assert.equal(await hit.text(), 'int main(void) { return 0; }\n');

  // Renamed local checkout folder: suffix matching resolves without manual path rules
  clearBrowserSourceRoots();
  const renamedHandle = makeMockDir('my_local_clone', {
    boards: {
      hpm5100evk: {
        'board.h': boardFile,
      },
    },
  });
  registerBrowserDirectoryHandle(renamedHandle);
  const boardOrig = '/ci/build/hpm_sdk/boards/hpm5100evk/board.h';
  const boardHit = await readBrowserDwarfSource(boardOrig, [boardOrig], false);
  assert.ok(boardHit, 'expected suffix match inside renamed local checkout');
  assert.equal(boardHit.resolvedPath, 'my_local_clone/boards/hpm5100evk/board.h');

  // Explicit path rule substitution works seamlessly too
  const rules = [{ id: 'r1', fromPrefix: '/ci/build/hpm_sdk', toPrefix: 'my_local_clone' }];
  const cands = sourceCandidates(boardOrig, 'my_local_clone/boards/hpm5100evk/board.h', rules, true);
  const mappedHit = await readBrowserDwarfSource(boardOrig, cands, true);
  assert.ok(mappedHit);
  assert.equal(mappedHit.name, 'board.h');

  clearBrowserSourceRoots();
});

test('browserSourceFs lazy FileList index resolves without 300-file truncation and guards ambiguous basenames', async () => {
  clearBrowserSourceRoots();
  const makeRelFile = (content: string, relPath: string) => {
    const name = relPath.split('/').pop()!;
    const f = new File([content], name, { lastModified: 1700000000000 });
    Object.defineProperty(f, 'webkitRelativePath', { value: relPath });
    return f;
  };

  const files = [
    makeRelFile('/* app a */', 'workspace/app_a/main.c'),
    makeRelFile('/* app b */', 'workspace/app_b/main.c'),
    ...Array.from({ length: 301 }, (_, i) => makeRelFile('', `workspace/src/${i}.c`)),
    makeRelFile(' '.repeat(2 * 1024 * 1024 + 1), 'workspace/drivers/gpio.c'),
  ];
  const root = registerBrowserFileList(files);
  assert.ok(root);
  assert.equal(root.fileCount, files.length);

  const hitB = await readBrowserDwarfSource('/remote/workspace/app_b/main.c', ['/remote/workspace/app_b/main.c'], false);
  assert.ok(hitB);
  assert.equal(await hitB.text(), '/* app b */');

  // Ambiguous bare filename must not match wrong main.c
  const ambiguous = await readBrowserDwarfSource('/unrelated/other/main.c', ['/unrelated/other/main.c'], false);
  assert.equal(ambiguous, null);

  // Unique filename resolves cleanly
  const uniqueHit = await readBrowserDwarfSource('/ci/src/gpio.c', ['/ci/src/gpio.c'], true);
  assert.ok(uniqueHit);
  assert.equal(uniqueHit.size, 2 * 1024 * 1024 + 1);

  clearBrowserSourceRoots();
});

test('parseDwarfLineSection joins DWARF v4 comp_dir and normalizes relative paths', () => {
  // Minimal synthetic DWARF v4 line table unit with relative directory "src" and file "../inc/foo.h"
  const bytes: number[] = [];
  const pushU16 = (v: number) => bytes.push(v & 0xff, (v >> 8) & 0xff);
  const pushU32 = (v: number) =>
    bytes.push(v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff);
  const pushStr = (s: string) => {
    for (let i = 0; i < s.length; i++) bytes.push(s.charCodeAt(i));
    bytes.push(0);
  };

  const headerBody: number[] = [];
  const hbPush = (...xs: number[]) => headerBody.push(...xs);
  const hbStr = (s: string) => {
    for (let i = 0; i < s.length; i++) headerBody.push(s.charCodeAt(i));
    headerBody.push(0);
  };
  hbPush(2); // min_inst_len
  hbPush(1); // max_ops_per_inst
  hbPush(1); // default_is_stmt
  hbPush(0xfb); // line_base (-5)
  hbPush(14); // line_range
  hbPush(13); // opcode_base
  hbPush(0, 1, 1, 1, 1, 0, 0, 0, 1, 0, 0, 1); // standard_opcode_lengths
  hbStr('src'); // include_directories[1] = "src" (relative to comp_dir)
  hbPush(0); // end of include_directories
  hbStr('../inc/foo.h'); // file[1] in dir 1 -> <comp_dir>/inc/foo.h
  hbPush(1, 0, 0); // dir_idx=1, mtime=0, size=0
  hbPush(0); // end of file_names

  const program = [
    0, 5, 2, 0x00, 0x00, 0x00, 0x80, // DW_LNE_set_address 0x80000000
    1, // DW_LNS_copy (line 1)
    2, 2, // DW_LNS_advance_pc +4
    0, 1, 1, // DW_LNE_end_sequence
  ];

  const unitLength = 2 + 4 + headerBody.length + program.length;
  pushU32(unitLength);
  pushU16(4); // DWARF v4
  pushU32(headerBody.length);
  bytes.push(...headerBody, ...program);
  void pushStr;

  const compDirs = new Map([[0, '/home/dev/project']]);
  const parsed = parseDwarfLineSection(new Uint8Array(bytes), true, 32, undefined, undefined, compDirs);
  assert.equal(parsed.unitCount, 1);
  assert.deepEqual(parsed.files, ['/home/dev/project/inc/foo.h']);
  assert.equal(parsed.addressToLine.get(0x80000000)?.path, '/home/dev/project/inc/foo.h');
});

test('parseElfAsync decompresses SHF_COMPRESSED DWARF5 debug sections in browser mode', async () => {
  const fixture = path.resolve('src-tauri/tests/fixtures/freertos6750/O2-dwarf5.elf');
  assert.ok(fs.existsSync(fixture), 'tracked compressed DWARF5 fixture is required');
  const bytes = new Uint8Array(fs.readFileSync(fixture));
  const elf = await parseElfAsync(bytes, 'O2-dwarf5.elf');
  assert.ok(elf.dwarfStats, 'expected SHF_COMPRESSED .debug_line to be decompressed and parsed');
  assert.ok(elf.dwarfStats.unitCount >= 9);
  assert.ok(elf.dwarfStats.mappedAddresses > 1000);
  assert.ok(elf.dwarfStats.files.some((f) => f.endsWith('main.c')));
});

function compressedDebugElf(declared: number, payload: Uint8Array): Uint8Array {
  const names = Buffer.from('\0.shstrtab\0.debug_line\0');
  const shstrOffset = 52;
  const sectionOffset = shstrOffset + names.length;
  const header = Buffer.alloc(12);
  header.writeUInt32LE(1, 0); // ELFCOMPRESS_ZLIB
  header.writeUInt32LE(declared >>> 0, 4);
  header.writeUInt32LE(1, 8);
  const sectionData = Buffer.concat([header, payload]);
  const shoff = sectionOffset + sectionData.length;
  const out = Buffer.alloc(shoff + 3 * 40);
  out.write('\x7fELF', 0, 'latin1');
  out[4] = 1; // ELFCLASS32
  out[5] = 1; // little-endian
  out[6] = 1;
  out.writeUInt16LE(1, 16); // ET_REL
  out.writeUInt16LE(243, 18); // EM_RISCV
  out.writeUInt32LE(1, 20);
  out.writeUInt32LE(shoff, 32);
  out.writeUInt16LE(52, 40);
  out.writeUInt16LE(40, 46); // e_shentsize
  out.writeUInt16LE(3, 48);
  out.writeUInt16LE(1, 50);
  names.copy(out, shstrOffset);
  sectionData.copy(out, sectionOffset);
  out.writeUInt32LE(1, shoff + 40); // .shstrtab
  out.writeUInt32LE(3, shoff + 40 + 4); // SHT_STRTAB
  out.writeUInt32LE(shstrOffset, shoff + 40 + 16);
  out.writeUInt32LE(names.length, shoff + 40 + 20);
  out.writeUInt32LE(11, shoff + 80); // .debug_line
  out.writeUInt32LE(1, shoff + 80 + 4);
  out.writeUInt32LE(0x800, shoff + 80 + 8); // SHF_COMPRESSED
  out.writeUInt32LE(sectionOffset, shoff + 80 + 16);
  out.writeUInt32LE(sectionData.length, shoff + 80 + 20);
  return out;
}

test('browser ELF decompression requires the exact declared section size', async () => {
  const content = Buffer.from('hello debug section');
  const valid = await decompressElfDebugSections(
    compressedDebugElf(content.length, deflateSync(content)),
  );
  assert.deepEqual(Buffer.from(valid['.debug_line']!), content);
  // A truncated section is invalid even when decompression succeeds.
  const oversized = await decompressElfDebugSections(
    compressedDebugElf(content.length + 1, deflateSync(content)),
  );
  assert.deepEqual(Object.keys(oversized), []);
  // Header lies about the inflated size: streamed output is cut off at the declared bound.
  const bomb = await decompressElfDebugSections(
    compressedDebugElf(4, deflateSync(Buffer.alloc(4096))),
  );
  assert.deepEqual(Object.keys(bomb), []);
});

test('browser ELF accepts a valid debug section above 64 MiB', async () => {
  const size = 64 * 1024 * 1024 + 1;
  const compressed = deflateSync(Buffer.alloc(size, 42), { level: 1 });
  const sections = await decompressElfDebugSections(compressedDebugElf(size, compressed));
  assert.equal(sections['.debug_line']?.length, size);
  assert.equal(sections['.debug_line']?.at(-1), 42);
});
