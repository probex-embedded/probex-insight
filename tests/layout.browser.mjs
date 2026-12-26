// SPDX-License-Identifier: BSD-3-Clause
import { test } from 'node:test';
import { checkInChromium } from './chromium.mjs';

for (const panel of ['inspector', 'editor', 'capture', 'connection']) {
  test(`Chinese and English ${panel} controls stay in place`, t =>
    checkInChromium(t, panel + 'Layout.html'));
}
