import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/src/**/*.test.ts', 'scripts/**/*.test.ts'],
    // Those that need a server have a run of their own: `pnpm test:db`.
    exclude: ['**/node_modules/**', '**/*.db.test.ts'],
    environment: 'node',
    restoreMocks: true,
  },
});
