// SPDX-License-Identifier: BSD-3-Clause
import { test } from 'node:test';
import { checkInChromium } from './chromium.mjs';

for (const panel of ['inspector', 'editor', 'capture', 'connection']) {
  test(`Chinese and English ${panel} controls stay in place`, t =>
    checkInChromium(t, panel + 'Layout.html'));
}

test('Workbench defaults fit the dock and preserve edited layouts across resizes and reloads', t =>
  checkInChromium(t, 'workbenchLayout.html', { width: 1920 }));

test('Chinese and English dialogs and context menus fit after snapping a window', t =>
  checkInChromium(t, 'compactWindows.html'));

test('Scope locks complete sweeps and fades traces independently of cursors, axes and exports', t =>
  checkInChromium(t, 'scopeDisplay.html'));

test('Scope channel settings edit frozen axes, preserve exports and clip persistence in both languages', t =>
  checkInChromium(t, 'scopeChannels.html', { width: 480 }));

test('Full workbench gates shortcuts, preview and offline replay with a simulated HPM target', t =>
  checkInChromium(t, 'reliability.html'));

test('Target recommendations preserve ambiguous selections and commit the highlighted model', t =>
  checkInChromium(t, 'targetSelection.html'));

test('Scope exports stored pages, exact probe ticks and a stable snapshot while recording continues', t =>
  checkInChromium(t, 'scopeRecording.html'));

test('SWO recorder follows probe limits and ignores stale capability replies', t =>
  checkInChromium(t, 'swoRecorder.html'));
