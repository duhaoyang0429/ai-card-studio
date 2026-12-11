import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@rcs/shared': resolve(__dirname, 'packages/shared/src/index.ts'),
    },
  },
  test: {
    environment: 'node',
    include: [
      'packages/**/__tests__/**/*.spec.ts',
      'apps/**/__tests__/**/*.spec.ts',
      'scripts/**/__tests__/**/*.spec.ts',
    ],
    clearMocks: true,
    restoreMocks: true,
  },
});
