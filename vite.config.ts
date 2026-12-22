// SPDX-License-Identifier: BSD-3-Clause
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import ispHashes from './catalog/wch/isp-hashes.json' with { type: 'json' };
import { defineConfig } from 'vite';

const rootDir = import.meta.dirname;

export default defineConfig(() => {
  const available = Object.entries(ispHashes).filter(([driver, hash]) => {
    const file = path.join(rootDir, 'public/loaders', 'wch-'+driver+'.bin');
    return existsSync(file) && createHash('sha256').update(readFileSync(file)).digest('hex') === hash;
  }).map(([driver]) => driver);
  return {
    define: { 'import.meta.env.WCH_ISP_DRIVERS': JSON.stringify(available) },
    plugins: [
      {
        name: 'exclude-test-fixtures',
        enforce: 'pre',
        transform(_code, id) {
          if (id.replaceAll('\\', '/').startsWith(rootDir.replaceAll('\\', '/') + '/tests/fixtures/')) {
            this.error(`Test fixture imported by application: ${id}`);
          }
        },
      },
      react(),
      tailwindcss(),
    ],
    resolve: {
      alias: {
        '@': path.resolve(rootDir, '.'),
      },
    },
    server: {
      watch: {
        ignored: ['**/src-tauri/target/**', '**/build/**', '**/dist/**'],
      },
    },
    build: {
      rolldownOptions: {
        output: {
          codeSplitting: {
            groups: [
              { name: 'vendor-react', test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/, priority: 30 },
              { name: 'vendor-dockview', test: /node_modules[\\/]dockview/, priority: 25 },
              { name: 'vendor-icons', test: /node_modules[\\/]lucide-react/, priority: 20 },
              { name: 'engine-core', test: /src[\\/]engine[\\/]/, priority: 15 },
            ],
          },
        },
      },
    },
  };
});
