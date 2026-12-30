import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/src/**/*.test.ts', 'scripts/**/*.test.ts'],
    // Those that need a server have runs of their own: `pnpm test:db` and `pnpm test:checks`.
    exclude: ['**/node_modules/**', '**/*.db.test.ts', '**/*.checks.test.ts'],
    environment: 'node',
    restoreMocks: true,
    // Some go through every moment at which something can fail, on machines that do more than this.
    testTimeout: 20_000,
  },
});
