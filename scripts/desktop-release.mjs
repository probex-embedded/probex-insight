// SPDX-License-Identifier: BSD-3-Clause
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const targets = {
  '.msi': ['windows-x86_64-msi'],
  '.exe': ['windows-x86_64-nsis'],
  '.app.tar.gz': ['darwin-aarch64', 'darwin-x86_64'],
  '.deb': ['linux-x86_64-deb'],
  '.rpm': ['linux-x86_64-rpm'],
  '.AppImage': ['linux-x86_64-appimage'],
};

export function releaseVersion(tag) {
  if (!/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag)) {
    throw new Error('Expected a stable vMAJOR.MINOR.PATCH release tag');
  }
  return tag.slice(1);
}

// The CLI warns but still emits signatures if a different private key is used.
// Compare the embedded Minisign key IDs before publishing the release.
function keyId(lines) {
  const packet = Buffer.from(lines[1] ?? '', 'base64');
  if (packet.length < 10) throw new Error('Missing signing key ID');
  return packet.subarray(2, 10);
}

const decode = value => Buffer.from(value, 'base64').toString().split('\n');

export function buildManifest(version, baseUrl, assets, readSignature, pubkey) {
  const expected = keyId(decode(pubkey));
  const platforms = {};
  for (const [suffix, keys] of Object.entries(targets)) {
    const files = assets.filter(name => name.endsWith(suffix));
    const [name] = files;
    if (files.length !== 1 || !assets.includes(name + '.sig') || /[/\\]/.test(name)) {
      throw new Error('Expected one signed installer for ' + suffix);
    }
    const signature = readSignature(name + '.sig').trim();
    const lines = decode(signature);
    if (!keyId(lines).equals(expected)) throw new Error('Wrong signing key for ' + name);
    const comment = lines[2];
    if (!comment?.trim().split('\t').includes('version:' + version)) {
      throw new Error('Missing or incorrect signed version for ' + name);
    }
    const url = baseUrl + '/' + encodeURIComponent(name);
    for (const key of keys) platforms[key] = { url, signature };
  }
  return { version, platforms };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const tag = process.env.GITHUB_REF_NAME;
  const version = releaseVersion(tag);
  const repo = process.env.GITHUB_REPOSITORY;
  const json = path => JSON.parse(readFileSync(path, 'utf8'));
  const write = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2) + '\n');
  const pubkey = process.env.TAURI_SIGNING_PUBLIC_KEY?.trim();
  if (!pubkey) throw new Error('Set the TAURI_SIGNING_PUBLIC_KEY repository variable');
  if (process.argv[2] === 'configure') {
    const path = 'src-tauri/tauri.conf.json';
    const config = json(path);
    config.version = version;
    config.bundle.createUpdaterArtifacts = true;
    config.plugins.updater.pubkey = pubkey;
    config.plugins.updater.endpoints = [`https://github.com/${repo}/releases/latest/download/latest.json`];
    write(path, config);
  } else if (process.argv[2] === 'manifest') {
    const assets = json('assets.json').assets.map(asset => asset.name);
    const url = `https://github.com/${repo}/releases/download/${tag}`;
    write('latest.json', buildManifest(version, url, assets, name => readFileSync('signatures/' + name, 'utf8'), pubkey));
  } else {
    throw new Error('Expected configure or manifest');
  }
}
