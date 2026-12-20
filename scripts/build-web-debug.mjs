// SPDX-License-Identifier: BSD-3-Clause
import { execFileSync } from 'node:child_process';
import { copyFileSync } from 'node:fs';

const target = 'wasm32-unknown-unknown';
execFileSync('cargo', ['build', '--locked', '--release', '--manifest-path', 'web-debug/Cargo.toml',
  '--target-dir', 'web-debug/target', '--target', target], { stdio: 'inherit' });
copyFileSync(`web-debug/target/${target}/release/probex_web_debug.wasm`, 'public/probex-debug.wasm');

execFileSync('cargo', ['build', '--locked', '--release', '--manifest-path', 'web-cortex/Cargo.toml',
  '--target-dir', 'web-cortex/target', '--target', target], { stdio: 'inherit' });
copyFileSync(`web-cortex/target/${target}/release/probex_web_cortex.wasm`, 'public/probex-cortex.wasm');
