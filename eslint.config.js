import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import { fileURLToPath } from 'node:url';

const rootDir = fileURLToPath(new URL('.', import.meta.url));

export default tseslint.config(
  { ignores: ['**/node_modules/**', '**/dist/**', 'docs/prototype/**', '**/test-results/**', '**/playwright-report/**', '.local/**', '.audit-remote-*/**'] },
  js.configs.recommended, ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.node }, ecmaVersion: 2023, sourceType: 'module', parserOptions: { tsconfigRootDir: rootDir } },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/consistent-type-imports': 'error',
      'no-console': ['error', { allow: ['warn', 'error'] }],
      'no-restricted-imports': ['error', { patterns: [{ group: ['@fenshen/*'], message: 'Standalone repository must not depend on the former WPS workspace.' }, { group: ['@starmeta-ai/*/src/*'], message: 'Use public workspace package exports.' }] }],
    },
  },
  { files: ['apps/web/src/**/*.{ts,tsx}'], languageOptions: { globals: { ...globals.browser } } },
  { files: ['packages/**/*.ts'], rules: { 'no-restricted-imports': ['error', { patterns: ['@fenshen/*', '@starmeta-ai/rd-server', '@starmeta-ai/web'] }] } },
  { files: ['**/*.test.ts', '**/scripts/**'], rules: { 'no-console': 'off' } },
);
