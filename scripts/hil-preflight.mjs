#!/usr/bin/env node
// SPDX-License-Identifier: BSD-3-Clause
// Read-only host preflight for hardware-in-the-loop verification.
// It never opens a probe or touches a target; it only checks local
// prerequisites and prints the manual checklist. See docs/hardware-verification.md.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log(`Usage: node scripts/hil-preflight.mjs [--json] [--no-probe]

Checks local prerequisites for manual hardware verification (docs/hardware-verification.md).
This script is read-only and never opens a USB probe.

  --json       Print machine-readable results
  --no-probe   Do not require a connected ProbeX device`);
  process.exit(0);
}
const asJson = args.includes('--json');
const requireProbe = !args.includes('--no-probe');
const checks = [];
function check(name, ok, detail, required = true) {
  checks.push({ name, ok, detail, required });
}

function run(command, commandArgs, cwd = root) {
  return spawnSync(command, commandArgs, { cwd, encoding: 'utf8' });
}

// Node.js engine range from package.json.
try {
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  const [major, minor] = process.versions.node.split('.').map(Number);
  const ok = (major === 22 && minor >= 18) || (major === 24 && minor >= 11) || major > 24;
  check('node', ok, `running ${process.versions.node}; package.json requires ${pkg.engines?.node ?? 'unknown'}`);
} catch (error) {
  check('node', false, `cannot read package.json: ${error.message}`);
}

// Rust toolchain pinned by rust-toolchain.toml.
try {
  const pinned = (readFileSync(path.join(root, 'rust-toolchain.toml'), 'utf8').match(/channel\s*=\s*"([^"]+)"/) ?? [])[1];
  const result = run('rustc', ['--version']);
  const version = result.status === 0 ? result.stdout.trim() : '';
  const actual = (version.match(/rustc\s+(\S+)/) ?? [])[1];
  check('rustc', result.status === 0 && (!pinned || actual === pinned), pinned ? `pinned ${pinned}, found ${version || 'none'}` : version || 'rustc not found');
} catch (error) {
  check('rustc', false, `cannot read rust-toolchain.toml: ${error.message}`);
}

// Keep hardware tests reproducible from a clean tree.
const git = run('git', ['status', '--porcelain']);
check('git', git.status === 0 && git.stdout.trim() === '', git.status !== 0 ? 'git unavailable' : git.stdout.trim() === '' ? 'working tree clean' : 'working tree has uncommitted changes');

// Optional firmware-build inputs (needed only for FreeRTOS/XPI fixture builds).
const sdk = process.env.HPM_SDK_BASE;
check('HPM_SDK_BASE', Boolean(sdk && existsSync(sdk)), sdk ? sdk : 'unset (optional unless building SDK fixtures)', false);
const toolchain = process.env.GNURISCV_TOOLCHAIN_PATH;
check('GNURISCV_TOOLCHAIN_PATH', Boolean(toolchain && existsSync(toolchain)), toolchain ? toolchain : 'unset (optional unless building SDK fixtures)', false);

const platform = process.platform;
if (platform === 'linux') {
  const rule = '/etc/udev/rules.d/99-probex-usb.rules';
  let same = false;
  if (existsSync(rule)) {
    try {
      same = readFileSync(rule, 'utf8').trim() === readFileSync(path.join(root, 'src-tauri/resources/99-probex-usb.rules'), 'utf8').trim();
    } catch { /* unreadable */ }
  }
  check('udev', same, existsSync(rule) ? (same ? rule : `${rule} differs from repository copy`) : `missing ${rule} (see README Linux USB permissions)`);
  let probes = [];
  try {
    probes = readdirSync('/dev/serial/by-id').filter((name) => /HPMicro_ProbeX/i.test(name));
  } catch { /* directory absent */ }
  check('probe', !requireProbe || probes.length > 0, probes.length ? probes.join(', ') : 'no /dev/serial/by-id/*HPMicro_ProbeX* device found');
} else {
  check('udev', true, `skipped on ${platform}`, false);
  check('probe', true, `USB device detection is automatic on ${platform}; select the probe in the app`, false);
}

const gdb = run('gdb-multiarch', ['--version']);
const gdbOk = gdb.status === 0 || Boolean(process.env.RISCV_GDB && existsSync(process.env.RISCV_GDB));
check('gdb', gdbOk, gdb.status === 0 ? gdb.stdout.split('\n')[0] : process.env.RISCV_GDB ? `RISCV_GDB=${process.env.RISCV_GDB}` : 'install gdb-multiarch or set RISCV_GDB for the live GDB replay test', false);

const failed = checks.filter((item) => item.required && !item.ok);
if (asJson) {
  console.log(JSON.stringify({ checks, ok: failed.length === 0 }, null, 2));
} else {
  for (const item of checks) {
    const mark = item.ok ? 'PASS' : item.required ? 'FAIL' : 'WARN';
    console.log(`[${mark}] ${item.name}: ${item.detail}`);
  }
  console.log('\nNext: follow docs/hardware-verification.md. This preflight did not open the probe or target.');
}
process.exit(failed.length === 0 ? 0 : 1);
