// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildManifest, releaseVersion } from '../scripts/desktop-release.mjs';

test('only stable release tags set the desktop version', () => {
  assert.equal(releaseVersion('v0.3.0'), '0.3.0');
  for (const tag of ['v2.0.0-rc.1', 'v2', 'v02.1.3']) assert.throws(() => releaseVersion(tag));
});

test('map signed bundles to their installer type and both universal macOS architectures', t => {
  const dir = mkdtempSync(join(tmpdir(), 'probex-release-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const signer = (...args) => execFileSync(process.execPath, ['node_modules/@tauri-apps/cli/tauri.js', 'signer', ...args], { stdio: 'pipe' });
  const key = join(dir, 'test.key');
  const file = join(dir, 'package');
  writeFileSync(file, 'fixture');
  signer('generate', '--ci', '-p', '', '-w', key);
  signer('sign', '-f', key, '-p', '', '--app-version', '2.1.3', file);
  const signature = readFileSync(file + '.sig', 'utf8');
  const pubkey = readFileSync(key + '.pub', 'utf8');
  const assets = ['.exe', '.msi', '.app.tar.gz', '.deb', '.rpm', '.AppImage']
    .flatMap(ext => ['ProbeX Insight' + ext, 'ProbeX Insight' + ext + '.sig']);
  const manifest = (files, version = '2.1.3') => buildManifest(version, 'https://example.org', files, () => signature, pubkey);
  const { platforms } = manifest(assets);
  assert.equal(Object.keys(platforms).length, 7);
  assert.equal(platforms['darwin-aarch64'].url, platforms['darwin-x86_64'].url);
  assert.equal(platforms['linux-x86_64-deb'].url, 'https://example.org/ProbeX%20Insight.deb');
  assert.ok(platforms['windows-x86_64-nsis'].url.endsWith('.exe'));
  const wrongKey = Buffer.from('header\n' + Buffer.alloc(42).toString('base64')).toString('base64');
  assert.throws(() => buildManifest('2.1.3', '', assets, () => signature, wrongKey), /Wrong signing key/);
  assert.throws(() => manifest(assets.slice(0, -1)), /signed installer/);
  assert.throws(() => manifest([...assets, 'other.msi']), /signed installer/);
  assert.throws(() => manifest(assets, '2.1.4'), /signed version/);
});
