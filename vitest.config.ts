import { defineConfig } from 'vitest/config';

/**
 * Integration tests run against the real Neon database, in a separate `test` schema
 * (CLAUDE.md §2), which test/global-setup.ts brings up to date with the migrations first.
 */
export default defineConfig({
  test: {
    // Tests run on a developer's computer, far from Neon: allow slow transactions.
    env: { NODE_ENV: 'test', DB_SCHEMA: 'test', DB_TX_TIMEOUT_MS: '90000' },
    globalSetup: ['test/global-setup.ts'],
    setupFiles: ['test/load-env.ts'],
    fileParallelism: false,
    // Long limits: every step is a round trip from a developer's computer to Neon.
    testTimeout: 300_000,
    hookTimeout: 300_000,
  },
});
