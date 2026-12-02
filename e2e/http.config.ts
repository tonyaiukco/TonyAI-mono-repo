import { defineConfig } from '@playwright/test';
import { resolve } from 'node:path';
import fullConfig, { apiServer } from '../playwright.config';

// Each selected file uses only the request fixture. Keep its real API and
// database setup, including the shared post-run cleanup.
const httpFiles = [
  'bulk-submit-refusals',
  'bulk-upload-api',
  'bulk-upload-isolation',
  'bulk-upload-xlsx',
  'evidence-retention',
  'malformed-id',
  'period-value-canonical',
  'subsidiary-contact',
];

export default defineConfig({
  ...fullConfig,
  testDir: __dirname,
  // Request traces can contain passwords, bearer tokens and local service credentials.
  use: { ...fullConfig.use, trace: 'off' },
  globalSetup: resolve(__dirname, 'global-setup.ts'),
  globalTeardown: resolve(__dirname, 'global-teardown.ts'),
  projects: [{ name: 'http', testMatch: httpFiles.map((file) => `**/${file}.spec.ts`) }],
  webServer: [apiServer],
});
