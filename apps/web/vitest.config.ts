import { configDefaults, defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

// Pure logic and catalogue tests run in Node, including those beside components.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['**/*.spec.{ts,tsx}'],
    exclude: [...configDefaults.exclude, '.next/**'],
  },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('.', import.meta.url)),
    },
  },
});
