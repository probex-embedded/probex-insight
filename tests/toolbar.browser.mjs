// SPDX-License-Identifier: BSD-3-Clause
import { test } from 'node:test';
import { checkInChromium } from './chromium.mjs';

test('Attach, release and debugger state changes preserve toolbar geometry', t =>
  checkInChromium(t, 'toolbar.html', {
    width: 1920,
    plugins: [{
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
    }],
  }));
