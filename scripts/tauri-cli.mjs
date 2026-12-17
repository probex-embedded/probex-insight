#!/usr/bin/env node
// SPDX-License-Identifier: BSD-3-Clause
// Wrapper around the pinned local `@tauri-apps/cli` devDependency that keeps
// `sudo npm run tauri:build` working without downloading an unpinned CLI.
//
// Running the Tauri CLI via sudo is a common workaround when the desktop session
// has exhausted the per-user inotify instance limit. However, sudo resets HOME
// to /root and strips proxy/mirror environment variables, so:
//   - rustup looks for a toolchain in /root/.rustup and tries to download one;
//   - cargo ignores the user's ~/.cargo/config.toml cache/mirror.
// The wrapper reuses the invoking user's installed rustup toolchain and cargo
// home, falls back to the TUNA rustup mirror, and restores ownership of files
// created by root so a later non-sudo build still works.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const env = { ...process.env };
const args = process.argv.slice(2);

function resolveSudoUser() {
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) return null;
  const name = process.env.SUDO_USER;
  if (!name || name === 'root') return null;

  let home = null;
  let uid = Number(process.env.SUDO_UID || 0);
  let gid = Number(process.env.SUDO_GID || 0);
  try {
    for (const line of readFileSync('/etc/passwd', 'utf8').split('\n')) {
      const fields = line.split(':');
      if (fields[0] !== name) continue;
      if (fields.length >= 6) home = fields[5];
      if (!uid) uid = Number(fields[2] || 0);
      if (!gid) gid = Number(fields[3] || 0);
      break;
    }
  } catch {
    // /etc/passwd is expected to exist on Unix; ignore lookup failures.
  }
  return { name, home, uid, gid };
}

const sudoUser = resolveSudoUser();
const reusedPaths = [];

if (sudoUser) {
  // Reuse the invoking user's installed toolchain and cargo cache instead of
  // downloading/building everything again under /root.
  if (sudoUser.home) {
    if (!env.RUSTUP_HOME) {
      const rustupHome = path.join(sudoUser.home, '.rustup');
      if (existsSync(rustupHome)) {
        env.RUSTUP_HOME = rustupHome;
        reusedPaths.push(rustupHome);
      }
    }
    if (!env.CARGO_HOME) {
      const cargoHome = path.join(sudoUser.home, '.cargo');
      if (existsSync(cargoHome)) {
        env.CARGO_HOME = cargoHome;
        reusedPaths.push(cargoHome);
      }
    }
    // Make user-installed toolchain shims visible to sudo's restricted PATH.
    const cargoBin = path.join(sudoUser.home, '.cargo', 'bin');
    if (existsSync(cargoBin)) {
      env.PATH = env.PATH ? `${cargoBin}:${env.PATH}` : cargoBin;
    }
  }
}

// When running as root/sudo without a reusable toolchain, default rustup
// downloads to the TUNA mirror instead of static.rust-lang.org.
if ((sudoUser || process.getuid?.() === 0) && !env.RUSTUP_HOME) {
  if (!env.RUSTUP_DIST_SERVER) {
    env.RUSTUP_DIST_SERVER = 'https://mirrors.tuna.tsinghua.edu.cn/rustup';
  }
  if (!env.RUSTUP_UPDATE_ROOT) {
    env.RUSTUP_UPDATE_ROOT = 'https://mirrors.tuna.tsinghua.edu.cn/rustup/rustup';
  }
}

const useCustomCli = Boolean(env.TAURI_CLI);
const localCli = path.join(
  rootDir,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'tauri.cmd' : 'tauri',
);
if (!useCustomCli && !existsSync(localCli)) {
  console.error('Missing local @tauri-apps/cli. Run npm ci/install first.');
  process.exit(1);
}
const command = useCustomCli ? env.TAURI_CLI : localCli;
const commandArgs = args;

const result = spawnSync(command, commandArgs, {
  cwd: rootDir,
  env,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});

function restoreOwnership(target) {
  if (!existsSync(target)) return;
  // find does not follow symlinks. Keep chown from following them either.
  const cleanup = spawnSync(
    'find',
    [target, '-xdev', '-user', '0', '-exec', 'chown', '-h', `${sudoUser.uid}:${sudoUser.gid}`, '{}', '+'],
    { stdio: 'inherit' },
  );
  if (cleanup.status !== 0) console.warn(`Could not fully restore ownership of ${target}`);
}

// Files created by root would otherwise block a later non-sudo build.
if (sudoUser && sudoUser.uid > 0) {
  const generated = [
    'dist',
    'node_modules/.vite',
    'src-tauri/Cargo.lock',
    'src-tauri/gen',
    'src-tauri/target',
  ];
  for (const rel of generated) restoreOwnership(path.join(rootDir, rel));
  for (const dir of reusedPaths) restoreOwnership(dir);
}

if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}
if (result.signal) process.kill(process.pid, result.signal);
process.exit(result.status ?? 1);
