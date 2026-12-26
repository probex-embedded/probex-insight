// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createServer } from 'vite';

export async function checkInChromium(t, page, { plugins = [], width = 1400, virtualMs = 6000 } = {}) {
  const profile = await mkdtemp(join(tmpdir(), 'probex-browser-'));
  t.after(() => rm(profile, { recursive: true, force: true, maxRetries: 3 }));
  const server = await createServer({
    plugins,
    cacheDir: join(profile, 'vite'),
    server: { host: '127.0.0.1', port: 0, hmr: false },
  });
  t.after(() => server.close());
  await server.listen();
  const url = new URL('tests/' + page, server.resolvedUrls.local[0]);
  const { stdout, stderr } = await promisify(execFile)(process.env.CHROME || 'google-chrome', [
    '--headless', '--disable-gpu', '--disable-background-networking', '--no-first-run',
    '--disable-features=WebUSB', '--user-data-dir=' + join(profile, 'chrome'), '--window-size=' + width + ',940',
    ...(virtualMs ? ['--virtual-time-budget=' + virtualMs] : []), '--enable-logging=stderr', '--dump-dom', url.href,
  ], { timeout: 30000, maxBuffer: 4 * 1024 * 1024 });
  const result = stdout.match(/<output>([^<]+)<\/output>/)?.[1];
  const errors = stderr.split('\n').filter(line => line.includes('CONSOLE')).slice(-4);
  assert.equal(result, 'PASS', [page, result, ...errors].join('\n'));
}
