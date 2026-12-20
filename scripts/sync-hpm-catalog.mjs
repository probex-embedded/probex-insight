// SPDX-License-Identifier: BSD-3-Clause
// Keep board-specific interface and Flash data separate from shared SoC properties.
// Merges EVK board definitions + family workspace RAM maps from probex-targets with
// the full package-qualified HPMicro SoC part inventory from hpm_iar_enablement/scripts/hpm_socs.yaml.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const root = join(process.env.PROBEX_SOLUTION || '../probex-solution', 'host-tools/crates/probex-targets');
const read = (name) => JSON.parse(readFileSync(join(root, name), 'utf8'));
const { schema_version, boards } = read('boards.json');
const xpi = read('xpi_manifest.json');
assert.equal(schema_version, 1);

const iarCandidates = [
  process.env.HPM_IAR_ENABLEMENT,
  '/mnt/work/repos/hpm-iar-enablement',
  '/mnt/d/repos/hpm_iar_enablement',
  '../hpm_iar_enablement',
].filter(Boolean);
const iarRoot = iarCandidates.find((dir) => existsSync(join(dir, 'scripts/hpm_socs.yaml')));

const parts = new Map();
const familyAnchors = new Map();
const hex = (n) => n.toString(16).padStart(8, '0');
const LOADER_RAM_BYTES = 0x50a0;

function parseU32(word) {
  const clean = String(word).trim();
  const n = /^0x/i.test(clean) ? Number.parseInt(clean.slice(2), 16) : Number.parseInt(clean, 10);
  assert(Number.isSafeInteger(n) && n >= 0 && n <= 0xffffffff, 'Invalid u32: ' + word);
  return n;
}

// Mirror probex-targets/src/xpi.rs::parse_bank_declaration.
function parseBankDeclaration(words) {
  const line = words.join(' ').split('#')[0].trim();
  const tokens = line ? line.split(/\s+/) : [];
  assert(
    tokens.length >= 10 &&
      tokens.length <= 12 &&
      tokens[0] === 'flash' &&
      tokens[1] === 'bank' &&
      tokens[3] === 'hpm_xpi',
    'Unsupported XPI bank declaration: ' + line,
  );
  const flashBase = parseU32(tokens[4]);
  const length = parseU32(tokens[5]);
  assert(length > 0 && flashBase + length <= 0x100000000, 'Invalid XPI bank window: ' + line);
  return {
    name: tokens[2],
    flashBase,
    length,
    controllerBase: parseU32(tokens[9]),
    header: tokens.length === 12 ? 0xfcf90002 : 0xfcf90001,
    opt0: tokens[10] !== undefined ? parseU32(tokens[10]) : 7,
    opt1: tokens[11] !== undefined ? parseU32(tokens[11]) : 0,
  };
}

function bankConfigKey(bank) {
  return [bank.name, bank.flashBase, bank.controllerBase, bank.header, bank.opt0, bank.opt1];
}

function normalizeRegionName(label, start) {
  const upper = String(label ?? '').trim().toUpperCase();
  if (upper === 'ILM' || start === 0) return 'ILM';
  if (upper === 'DLM') return 'DLM';
  if (upper === 'AXI SRAM') return 'AXI';
  if (upper === 'SHARE RAM') return 'Shared';
  if (upper === 'AHB SRAM') return 'AHB';
  if (upper === 'APB SRAM') return 'APB';
  if (upper.includes('SLV')) return upper.replaceAll('_', ' ');
  return start === 0x80000 || start === 0x200000 ? 'DLM' : 'RAM';
}

function extractWorkspaceRam(value) {
  const source = value.workspace?.length ? value.workspace : value.memory;
  const raw = source.filter((r) => r.type === 'ram');
  const slvStarts = new Set(
    raw
      .filter((r) => String(r.label ?? '').toUpperCase().includes('SLV'))
      .map((r) => parseU32(r.start)),
  );
  const ram = raw
    .map((r) => {
      const start = parseU32(r.start);
      const length = parseU32(r.length);
      const end = start + length;
      assert(
        Number.isSafeInteger(start) &&
          start >= 0 &&
          Number.isSafeInteger(end) &&
          end > start &&
          end <= 0xffffffff,
      );
      const isSlv = String(r.label ?? '').toUpperCase().includes('SLV');
      const name = normalizeRegionName(r.label, start);
      const entry = { name, start: hex(start), end: hex(end) };
      // Only attach per-hart SBA bus aliases when the SoC declares SLV alias windows
      // covering those bus bases (HPM6700/6400). Other HPMicro SoCs access ILM/DLM directly.
      if (!isSlv && Array.isArray(r.sba_start) && r.sba_start.length) {
        const buses = r.sba_start.map(parseU32);
        if (buses.every((b) => slvStarts.has(b))) {
          entry.bus = buses.map(hex);
        }
      }
      // Explicit slave alias windows require PMA/ELF .noncacheable* confirmation;
      // local ILM/DLM and AHB SRAM are hardware fixed-noncacheable.
      if (!isSlv && r.cpu_cache === 'fixed_noncacheable') {
        entry.uncached = true;
      }
      return entry;
    })
    .sort((a, b) => a.start.localeCompare(b.start));
  assert(ram.length && ram.every((r, i) => !i || ram[i - 1].end <= r.start));
  return ram;
}

/**
 * Parses `scripts/hpm_socs.yaml` from `hpm_iar_enablement` into all unique
 * package-qualified part numbers (e.g. `HPM6750xVMx`, `HPM6750xANx`) with
 * base part, package name, family, core ISA architecture, core count, and
 * primary XPI0 flash options.
 */
function parseIarSocsYaml(yamlText) {
  const result = new Map();
  let currentFamily = null;
  let currentCoreArch = null;
  let inPartNumbers = false;
  let partNumbersIndent = -1;
  let currentId = null;

  for (const rawLine of yamlText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = rawLine.search(/\S/);

    const archMatch = trimmed.match(/^-\s+core_arch:\s*"([^"]+)"/);
    if (archMatch) {
      currentCoreArch = archMatch[1];
      continue;
    }

    const famMatch = trimmed.match(/^-\s+family_name:\s*"([^"]+)"/);
    if (famMatch) {
      currentFamily = famMatch[1];
      inPartNumbers = false;
      currentId = null;
      continue;
    }

    if (trimmed === '- part_numbers:') {
      inPartNumbers = true;
      partNumbersIndent = indent;
      currentId = null;
      continue;
    }

    if (inPartNumbers && indent <= partNumbersIndent) {
      inPartNumbers = false;
      currentId = null;
      continue;
    }

    if (!inPartNumbers || !currentFamily) continue;

    const pnMatch = trimmed.match(/^-\s+((HPM[A-Z0-9]{4})x[A-Za-z0-9]+):$/);
    if (pnMatch) {
      const part = pnMatch[1];
      const basePart = pnMatch[2];
      currentId = part.toLowerCase();
      if (!result.has(currentId)) {
        result.set(currentId, {
          part,
          basePart,
          package: '',
          family: currentFamily,
          coreArch: currentCoreArch ?? '',
          cores: 1,
          xpi0Param: null,
        });
      }
      continue;
    }

    if (!currentId) continue;
    const entry = result.get(currentId);

    const pkgMatch = trimmed.match(/^-\s+package:\s*([A-Za-z0-9_-]+)/);
    if (pkgMatch && !entry.package) {
      entry.package = pkgMatch[1].toUpperCase();
      continue;
    }

    const coresMatch = trimmed.match(/^-\s+num_of_cores:\s*(\d+)/);
    if (coresMatch) {
      entry.cores = Math.max(entry.cores, Number.parseInt(coresMatch[1], 10));
      continue;
    }

    const xpiMatch = trimmed.match(/^-\s+xpi0_flash_param:\s*([^\s#]+)/);
    if (xpiMatch && !entry.xpi0Param) {
      const tokens = xpiMatch[1].split(',').map((t) => parseU32(t));
      assert(tokens.length === 2 || tokens.length === 3, 'Invalid xpi0_flash_param: ' + xpiMatch[1]);
      entry.xpi0Param = {
        controllerBase: tokens[0],
        header: tokens.length === 3 ? 0xfcf90002 : 0xfcf90001,
        opt0: tokens[1],
        opt1: tokens.length === 3 ? tokens[2] : 0,
      };
    }
  }
  return result;
}

// 1. Load board-verified parts & family workspace RAM anchors from probex-targets.
for (const [board, value] of Object.entries(boards)) {
  if (!value.part_number?.startsWith('HPM')) continue;
  const part = value.part_number;
  const basePart = part.split('x')[0];
  assert.match(basePart, /^HPM[A-Z0-9]{4}$/);
  assert.match(part, /^HPM[A-Z0-9]{4}x[A-Za-z0-9]+$/);
  const id = part.toLowerCase();
  const ram = extractWorkspaceRam(value);
  assert(
    ram.some((r) => r.start === '00000000' && Number.parseInt(r.end, 16) >= LOADER_RAM_BYTES),
    board + ': missing ILM workspace for unified XPI loader',
  );
  const manifest = xpi[board];
  const idcode = manifest?.idcode;
  assert.match(idcode, /^0x[0-9a-f]{8}$/i);
  const xpiBanks = (manifest?.flash_banks ?? []).map(parseBankDeclaration);
  assert.deepEqual(
    xpiBanks.map((b) => [b.flashBase, b.controllerBase, b.header, b.opt0, b.opt1]),
    manifest?.flash_configurations ?? [],
    board + ': generated XPI settings disagree with SDK bank declarations',
  );
  assert(
    xpiBanks.some((b) => b.name === value.xpi_controller),
    board + ': missing default XPI controller ' + value.xpi_controller,
  );
  const previous = parts.get(id);
  const partInfo = {
    part,
    basePart,
    package: '',
    family: value.family,
    coreArch: '',
    idcode,
    cores: value.cores ?? 1,
    ram,
  };
  if (previous) assert.deepEqual(previous.partInfo, partInfo, 'Conflicting RAM or identity for ' + part);
  const links = value.debug_transports ?? ['jtag4_wire'];
  assert(links.includes('jtag4_wire'));
  const flash = value.memory.find((r) => r.type === 'flash');
  const variants = previous?.boards ?? [];
  variants.push({
    id: board,
    partNumber: value.part_number,
    // Only the HPM5100 series implements cJTAG (OScan1) in silicon.
    cjtag: value.family === 'HPM5100' && links.includes('cjtag2_wire_oscan1'),
    flashBase: Number(flash?.start ?? 0),
    flashSizeKB: Number(flash?.length ?? 0) / 1024,
    xpiBanks,
  });
  parts.set(id, { partInfo, boards: variants });
  if (!familyAnchors.has(value.family)) {
    familyAnchors.set(value.family, { idcode, ram, xpiBanks });
  }
}
assert(parts.size);

// 2. Merge complete package-qualified HPMicro SoC inventory from hpm_iar_enablement/scripts/hpm_socs.yaml.
assert(iarRoot, 'Missing hpm_iar_enablement (set HPM_IAR_ENABLEMENT)');
const iarSocs = parseIarSocsYaml(readFileSync(join(iarRoot, 'scripts/hpm_socs.yaml'), 'utf8'));
assert(iarSocs.size >= 69, 'Expected at least 69 package-qualified HPMicro part numbers from hpm_socs.yaml');

for (const [id, soc] of iarSocs) {
  const existing = parts.get(id);
  if (existing) {
    existing.partInfo.cores = Math.max(existing.partInfo.cores, soc.cores);
    existing.partInfo.package = soc.package;
    existing.partInfo.coreArch = soc.coreArch;
    continue;
  }
  const anchor = familyAnchors.get(soc.family);
  assert(anchor, `Missing family anchor for ${soc.part} (${soc.family})`);
  const xpiBanks = anchor.xpiBanks.map((bank) => {
    if (!soc.xpi0Param) return { ...bank };
    return {
      ...bank,
      controllerBase: soc.xpi0Param.controllerBase,
      header: soc.xpi0Param.header,
      opt0: soc.xpi0Param.opt0,
      opt1: soc.xpi0Param.opt1,
    };
  });
  parts.set(id, {
    partInfo: {
      part: soc.part,
      basePart: soc.basePart,
      package: soc.package,
      family: soc.family,
      coreArch: soc.coreArch,
      idcode: anchor.idcode,
      cores: soc.cores,
      ram: anchor.ram,
    },
    xpiBanks,
    boards: [],
  });
}

for (const { boards: partBoards } of parts.values()) {
  for (const board of partBoards) assert(!parts.has(board.id), 'Board ID conflicts with chip: ' + board.id);
}

const catalog = Object.fromEntries(
  [...parts].sort().map(([id, { partInfo, xpiBanks: explicitBanks, boards: partBoards }]) => {
    let xpiBanks = explicitBanks;
    if (!xpiBanks) {
      const firstBanks = partBoards[0].xpiBanks;
      for (const board of partBoards.slice(1)) {
        assert.deepEqual(
          board.xpiBanks.map(bankConfigKey),
          firstBanks.map(bankConfigKey),
          id + ': conflicting XPI configurations across boards',
        );
      }
      xpiBanks = firstBanks.map((bank, i) => ({
        ...bank,
        length: Math.max(...partBoards.map((b) => b.xpiBanks[i].length)),
      }));
    }
    return [id, { ...partInfo, xpiBanks, boards: partBoards }];
  }),
);

// Optional second NOR window, independent of the SDK's boot Flash.
// Apply after inheritance so XPI0 option words never leak into XPI1.
const extra = JSON.parse(readFileSync('src-tauri/vendor/probex-host-tools/crates/probex-targets/xpi-secondary.json', 'utf8'));
for (const part of Object.values(catalog)) {
  if (!extra.parts.some(prefix => part.basePart.startsWith(prefix))) continue;
  for (const target of [part, ...part.boards]) {
    if (target.id && !extra.boards.includes(target.id)) continue;
    if (!target.xpiBanks.some(bank => bank.flashBase === extra.bank.flashBase)) target.xpiBanks.push(extra.bank);
  }
}

const path = 'src-tauri/src/hpm-catalog.json';
const output = JSON.stringify(catalog, null, 2) + '\n';
if (process.argv.includes('--check')) assert.equal(readFileSync(path, 'utf8'), output);
else writeFileSync(path, output);
console.log(parts.size + ' HPMicro parts');
