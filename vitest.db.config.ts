import { defineConfig } from 'vitest/config';

// The tests that need a Postgres server, named by MESSAGING_TEST_SERVER. Each file makes a database of
// its own there and drops it; no other one is opened.
export default defineConfig({
  test: {
    include: ['packages/*/src/**/*.db.test.ts'],
    environment: 'node',
    restoreMocks: true,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
