import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.{ts,mts}'],
    exclude: ['src/**/*.integration.test.ts'],
    setupFiles: ['src/network-guard.testkit.ts'],
    clearMocks: true,
    // Full-app tests are CPU-bound, so a busy machine or CI runner needs more than Vitest's 5 s default.
    testTimeout: 15_000,
    // Vitest's default is one less than the core count; the cap stops a many-core machine from running dozens of full-app workers that starve each other.
    maxWorkers: Math.min(4, Math.max(1, availableParallelism() - 1)),
  },
});
