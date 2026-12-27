// SPDX-License-Identifier: BSD-3-Clause
import { test } from 'node:test';
import { checkInChromium } from './chromium.mjs';

test('Memory viewer pagination, retry and inline errors in Chromium', t =>
  checkInChromium(t, 'memory-viewer.html'));
