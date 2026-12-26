// SPDX-License-Identifier: BSD-3-Clause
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

for (const width of [1080, 1280, 1366, 1439, 1440, 1480, 1504, 1536, 1719, 1720, 1920, 2560, 3072, 3840]) {
  test(`Probe identity and debug controls stay visible and stable at ${width}px`, t =>
    checkInChromium(t, 'toolbar.html', { width, plugins }));
}
