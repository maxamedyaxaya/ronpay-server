import js from '@eslint/js';
import tseslint from 'typescript-eslint';

/** Lint for the API (CLAUDE.md §1: each app has its own lint setup). */
export default tseslint.config(
  { ignores: ['src/generated/**', 'node_modules/**', 'dist/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      // Never print secrets by accident (CLAUDE.md §6): use the logger, which redacts them.
      'no-console': ['error', { allow: ['warn', 'error'] }],
    },
  },
  {
    files: ['scripts/**', 'src/seed.ts', 'src/create-admin.ts', 'src/mock-users.ts', 'test/**'],
    languageOptions: { globals: { console: 'readonly', process: 'readonly' } },
    rules: { 'no-console': 'off' },
  },
);
