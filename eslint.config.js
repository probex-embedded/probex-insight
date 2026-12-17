// SPDX-License-Identifier: BSD-3-Clause
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import globals from 'globals';

export default [
  { ignores: ['build/**', 'dist/**', 'coverage/**', 'src-tauri/target/**', 'src-tauri/gen/**'] },
  {
    files: ['**/*.{js,mjs,ts,tsx}'],
    rules: {
      ...js.configs.recommended.rules,
      'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none', varsIgnorePattern: '^_' }],
    },
  },
  { files: ['**/*.mjs', 'eslint.config.js'], languageOptions: { globals: globals.node } },
  {
    files: ['src-tauri/src/step_ipc.js'],
    languageOptions: { globals: { ...globals.browser, __STEP_KEY__: 'readonly' } },
  },
  {
    files: ['**/*.{ts,tsx}'],
    plugins: { '@typescript-eslint': tseslint.plugin },
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { project: './tsconfig.json', tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      'no-undef': 'off',
      'no-unused-vars': 'off',
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/no-explicit-any': 'error',
    },
  },
  {
    files: ['tests/**/*.test.ts'],
    rules: {
      // node:test owns completion and rejection of registered tests.
      '@typescript-eslint/no-floating-promises': ['error', {
        allowForKnownSafeCalls: [{ from: 'package', package: 'node', name: 'test' }],
      }],
    },
  },
];
