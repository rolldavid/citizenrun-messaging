import { defineConfig } from 'vitest/config';

// The rules of the server with the real checks of signatures. They need a Postgres server, as `test:db`
// does, and the built modules: in `packages/protected-core`, `sh build.sh check` and `sh build.sh web`.
export default defineConfig({
  test: {
    include: ['packages/*/src/**/*.checks.test.ts'],
    environment: 'node',
    restoreMocks: true,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
