import { defineConfig } from 'vitest/config';

// Pure TypeScript package with zero decorators; unplugin-swc is not needed.
export default defineConfig({
  test: {
    name: 'tracking',
    environment: 'node',
    include: ['test/**/*.test.ts'],
  },
});
