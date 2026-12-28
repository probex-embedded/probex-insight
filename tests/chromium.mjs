// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createServer } from 'vite';

// --dump-dom takes its snapshot at load. Hold one resource open until the
// fixture reports a verdict, including failures. File, Blob and IndexedDB
// operations must run on the same clock as the assertions that observe them.
function waitForResult() {
  const { promise, resolve } = Promise.withResolvers();
  return {
    name: 'wait-for-test-result',
    configureServer(server) {
      server.middlewares.use('/test-wait', (_, res) => void promise.then(() => res.end()));
      server.middlewares.use('/test-done', (_, res) => { resolve(); res.end(); });
    },
    transformIndexHtml() {
      return [
        { tag: 'img', attrs: { hidden: true, src: '/test-wait', alt: '' }, injectTo: 'body-prepend' },
        { tag: 'script', attrs: { type: 'module' }, injectTo: 'body', children: `
          const result = document.querySelector('output');
          const observer = new MutationObserver(check);
          function check() {
            if (result.textContent === 'Pending') return;
            observer.disconnect();
            void fetch('/test-done');
          }
          observer.observe(result, { childList: true, characterData: true, subtree: true });
          check();
        ` },
      ];
    },
  };
}

export async function checkInChromium(t, page, { plugins = [], width = 1400 } = {}) {
  const profile = await mkdtemp(join(tmpdir(), 'probex-browser-'));
  t.after(() => rm(profile, { recursive: true, force: true, maxRetries: 3 }));
  const server = await createServer({
    plugins: [...plugins, waitForResult()],
    cacheDir: join(profile, 'vite'),
    server: { host: '127.0.0.1', port: 0, hmr: false },
  });
  t.after(() => server.close());
  await server.listen();
  const url = new URL('tests/' + page, server.resolvedUrls.local[0]);
  const { stdout, stderr } = await promisify(execFile)(process.env.CHROME || 'google-chrome', [
    '--headless', '--disable-gpu', '--disable-background-networking', '--no-first-run',
    '--disable-features=WebUSB', '--user-data-dir=' + join(profile, 'chrome'), '--window-size=' + width + ',940',
    '--enable-logging=stderr', '--dump-dom', url.href,
  ], { timeout: 30000, maxBuffer: 4 * 1024 * 1024 });
  const result = stdout.match(/<output>([^<]+)<\/output>/)?.[1];
  const errors = stderr.split('\n').filter(line => line.includes('CONSOLE')).slice(-4);
  assert.equal(result, 'PASS', [page, result, ...errors].join('\n'));
}
