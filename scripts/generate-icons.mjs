#!/usr/bin/env node
// SPDX-License-Identifier: BSD-3-Clause
/**
 * ProbeX Insight — Cross-Platform Desktop Icon Generator (Tauri v2 + Web Favicon)
 *
 * Takes the master square artwork and generates spec-compliant:
 *  - src-tauri/icons/32x32.png, 128x128.png, 128x128@2x.png, icon.png (512x512 RGBA)
 *  - src-tauri/icons/icon.ico (multi-size Windows ICO: 16, 32, 48, 64, 128, 256)
 *  - src-tauri/icons/icon.icns (Apple ICNS container: icp4, icp5, ic07, ic08, ic09, ic10)
 *  - public/favicon.png (64x64 RGBA) & public/icon.png (256x256 RGBA)
 *
 * Uses Python 3 Pillow (preferred for high-quality Lanczos resizing) or ImageMagick `convert`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const root = process.cwd();
const srcImage =
  process.argv[2] ||
  path.join(root, 'src/assets/images/probex-monolith-reticle-oscillo-amber-1024x1024.png');

const tauriIconsDir = path.join(root, 'src-tauri/icons');
const publicDir = path.join(root, 'public');

fs.mkdirSync(tauriIconsDir, { recursive: true });
fs.mkdirSync(publicDir, { recursive: true });

if (!fs.existsSync(srcImage)) {
  console.error(`Source artwork not found: ${srcImage}`);
  process.exit(1);
}

function hasCommand(cmd, args = ['--version']) {
  try {
    execFileSync(cmd, args, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function generateWithPillow() {
  const pyScript = `
import os, sys
from PIL import Image, ImageDraw

src_path, tauri_dir, public_dir = sys.argv[1], sys.argv[2], sys.argv[3]
im = Image.open(src_path).convert('RGBA')
w, h = im.size
if w != h:
    side = min(w, h)
    left = (w - side) // 2
    top = (h - side) // 2
    im = im.crop((left, top, left + side, top + side))

# Detect whether source already has transparent corners (pre-masked rounded icon)
corners = [im.getpixel((0, 0))[3], im.getpixel((im.width - 1, 0))[3],
           im.getpixel((0, im.height - 1))[3], im.getpixel((im.width - 1, im.height - 1))[3]]
has_transparent_corners = max(corners) < 16

if not has_transparent_corners:
    # Legacy opaque square artwork: slight 96% center crop + 22% rounded mask
    crop_size = int(round(im.width * 0.96))
    margin = (im.width - crop_size) // 2
    im = im.crop((margin, margin, margin + crop_size, margin + crop_size))
    mask = Image.new('L', im.size, 0)
    radius = int(round(im.width * 0.22))
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, im.width - 1, im.height - 1), radius=radius, fill=255)
    im.putalpha(mask)

desktop_master = im

# For web favicon & compact TopBar badge, trim symmetric transparent outer padding if present
web_master = im
bbox = im.getbbox()
if bbox and has_transparent_corners:
    bw = bbox[2] - bbox[0]
    bh = bbox[3] - bbox[1]
    side = max(bw, bh)
    cx = (bbox[0] + bbox[2]) / 2.0
    cy = (bbox[1] + bbox[3]) / 2.0
    left = max(0, int(round(cx - side / 2.0)))
    top = max(0, int(round(cy - side / 2.0)))
    right = min(im.width, left + side)
    bottom = min(im.height, top + side)
    web_master = im.crop((left, top, right, bottom))

def save_resized(img, size, out_path):
    resized = img.resize((size, size), Image.Resampling.LANCZOS)
    resized.save(out_path, format='PNG')

save_resized(desktop_master, 1024, os.path.join(tauri_dir, '_tmp_1024.png'))
save_resized(desktop_master, 512, os.path.join(tauri_dir, 'icon.png'))
save_resized(desktop_master, 256, os.path.join(tauri_dir, '128x128@2x.png'))
save_resized(desktop_master, 128, os.path.join(tauri_dir, '128x128.png'))
save_resized(desktop_master, 64, os.path.join(tauri_dir, '_tmp_64.png'))
save_resized(desktop_master, 48, os.path.join(tauri_dir, '_tmp_48.png'))
save_resized(desktop_master, 32, os.path.join(tauri_dir, '32x32.png'))
save_resized(desktop_master, 16, os.path.join(tauri_dir, '_tmp_16.png'))

save_resized(web_master, 64, os.path.join(public_dir, 'favicon.png'))
save_resized(web_master, 256, os.path.join(public_dir, 'icon.png'))
`;
  execFileSync('python3', ['-c', pyScript, srcImage, tauriIconsDir, publicDir], {
    stdio: 'inherit',
  });
}

function generateWithImageMagick() {
  const resize = (input, size, outPath) => {
    execFileSync('convert', [
      input,
      '-resize',
      `${size}x${size}!`,
      '-define',
      'png:color-type=6',
      outPath,
    ]);
  };
  resize(srcImage, 1024, path.join(tauriIconsDir, '_tmp_1024.png'));
  resize(srcImage, 512, path.join(tauriIconsDir, 'icon.png'));
  resize(srcImage, 256, path.join(tauriIconsDir, '128x128@2x.png'));
  resize(srcImage, 128, path.join(tauriIconsDir, '128x128.png'));
  resize(srcImage, 64, path.join(tauriIconsDir, '_tmp_64.png'));
  resize(srcImage, 48, path.join(tauriIconsDir, '_tmp_48.png'));
  resize(srcImage, 32, path.join(tauriIconsDir, '32x32.png'));
  resize(srcImage, 16, path.join(tauriIconsDir, '_tmp_16.png'));

  execFileSync('convert', [
    srcImage,
    '-trim',
    '+repage',
    '-resize',
    '64x64!',
    '-define',
    'png:color-type=6',
    path.join(publicDir, 'favicon.png'),
  ]);
  execFileSync('convert', [
    srcImage,
    '-trim',
    '+repage',
    '-resize',
    '256x256!',
    '-define',
    'png:color-type=6',
    path.join(publicDir, 'icon.png'),
  ]);
}

if (hasCommand('python3', ['-c', 'import PIL'])) {
  generateWithPillow();
} else if (hasCommand('convert')) {
  generateWithImageMagick();
} else {
  console.error('Icon generation requires Python 3 Pillow (`PIL`) or ImageMagick `convert` on PATH.');
  process.exit(1);
}

const tmp16 = path.join(tauriIconsDir, '_tmp_16.png');
const tmp48 = path.join(tauriIconsDir, '_tmp_48.png');
const tmp64 = path.join(tauriIconsDir, '_tmp_64.png');
const tmp1024 = path.join(tauriIconsDir, '_tmp_1024.png');

const png16 = fs.readFileSync(tmp16);
const png32 = fs.readFileSync(path.join(tauriIconsDir, '32x32.png'));
const png48 = fs.readFileSync(tmp48);
const png64 = fs.readFileSync(tmp64);
const png128 = fs.readFileSync(path.join(tauriIconsDir, '128x128.png'));
const png256 = fs.readFileSync(path.join(tauriIconsDir, '128x128@2x.png'));
const png512 = fs.readFileSync(path.join(tauriIconsDir, 'icon.png'));
const png1024 = fs.readFileSync(tmp1024);

// Multi-size Windows ICO (PNG-in-ICO format supported by Windows Vista+ and Tauri WiX/NSIS)
function buildIco(entries) {
  const count = entries.length;
  const header = Buffer.alloc(6 + count * 16);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type = ICO
  header.writeUInt16LE(count, 4);

  let offset = header.length;
  entries.forEach((entry, i) => {
    const base = 6 + i * 16;
    const dim = entry.size >= 256 ? 0 : entry.size;
    header.writeUInt8(dim, base);
    header.writeUInt8(dim, base + 1);
    header.writeUInt8(0, base + 2); // palette
    header.writeUInt8(0, base + 3); // reserved
    header.writeUInt16LE(1, base + 4); // planes
    header.writeUInt16LE(32, base + 6); // bpp
    header.writeUInt32LE(entry.data.length, base + 8);
    header.writeUInt32LE(offset, base + 12);
    offset += entry.data.length;
  });

  return Buffer.concat([header, ...entries.map((e) => e.data)]);
}

const icoBytes = buildIco([
  { size: 16, data: png16 },
  { size: 32, data: png32 },
  { size: 48, data: png48 },
  { size: 64, data: png64 },
  { size: 128, data: png128 },
  { size: 256, data: png256 },
]);
fs.writeFileSync(path.join(tauriIconsDir, 'icon.ico'), icoBytes);

// Apple ICNS container with modern PNG chunks
function buildIcns(chunks) {
  const buffers = chunks.map(({ type, data }) => {
    const h = Buffer.alloc(8);
    h.write(type, 0, 4, 'ascii');
    h.writeUInt32BE(8 + data.length, 4);
    return Buffer.concat([h, data]);
  });
  const totalLen = 8 + buffers.reduce((sum, b) => sum + b.length, 0);
  const fileHeader = Buffer.alloc(8);
  fileHeader.write('icns', 0, 4, 'ascii');
  fileHeader.writeUInt32BE(totalLen, 4);
  return Buffer.concat([fileHeader, ...buffers]);
}

const icnsBytes = buildIcns([
  { type: 'icp4', data: png16 },
  { type: 'icp5', data: png32 },
  { type: 'ic07', data: png128 },
  { type: 'ic08', data: png256 },
  { type: 'ic09', data: png512 },
  { type: 'ic10', data: png1024 },
]);
fs.writeFileSync(path.join(tauriIconsDir, 'icon.icns'), icnsBytes);

// Remove temporary intermediate PNGs
for (const tmp of [tmp16, tmp48, tmp64, tmp1024]) {
  if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
}

console.log('Generated ProbeX Insight desktop icons cleanly in src-tauri/icons/ and public/.');
