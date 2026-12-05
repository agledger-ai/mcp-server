import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // The host-refusal tests stub node:crypto; verify-core has to be bundled
    // into the test for the stub to reach it.
    server: { deps: { inline: ['@agledger/verify-core'] } },
  },
});
