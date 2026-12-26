// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { checkInChromium } from './chromium.mjs';

const plugins = [{
  name: 'mock-workbench',
  enforce: 'pre',
  load(id) {
    // Mount the real App toolbar without discovery, polling or background panels.
    if (id.endsWith('/controllers/useWorkbenchEffects.ts')) return 'export function useWorkbenchEffects() {}';
    if (id.endsWith('/workbench/WorkbenchDock.tsx')) return 'export function WorkbenchDock() { return <main className="flex-1" />; }';
  },
  transform(code, id) {
    if (id.endsWith('/src/controllers/index.ts')) return code + `
      export const mockToolbar = true;
      export const connectProbeX = () => window.mockAttach();
      export const releaseTransport = () => window.mockRelease();
    `;
  },
}];

test('Desktop minimum size allows a half-screen window on 1920x1080 at 200% scale', () => {
  const config = JSON.parse(readFileSync(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8'));
  const [main] = config.app.windows;
  assert.ok(main.resizable && main.minWidth <= 480 && main.minHeight <= 420);
});

for (const width of [480, 540, 639, 640, 683, 768, 800, 899, 900, 960, 1024, 1079, 1080, 1280, 1366, 1439, 1440, 1480, 1504, 1536, 1719, 1720, 1920, 2560, 3072, 3840]) {
  test(`Probe identity and debug controls stay visible and stable at ${width}px`, t =>
    checkInChromium(t, 'toolbar.html', { width, plugins }));
}
