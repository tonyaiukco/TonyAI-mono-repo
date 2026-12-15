import { defineConfig } from '@playwright/test';
import fullConfig from '../playwright.config';

// Annual checks own their disposable fixtures. Avoid shared seed setup and sweeping teardown.
export default defineConfig({
  ...fullConfig,
  testDir: __dirname,
  testMatch: [
    '**/round3-operational-screens.spec.ts',
    '**/category-presentation.spec.ts',
    '**/annual-dashboard.spec.ts',
    '**/review-gate.spec.ts',
    '**/completeness-dashboard.spec.ts',
    '**/analytics.spec.ts',
    '**/reporting-context.spec.ts',
  ],
  grep: /the four operational screens|the selection lives in the URL|dashboard renders the emissions overview|with a company selected, the filter|Data Entry refuses a link|an invalid link is refused|all five screens share category order|live annual results|live §2|live W01|render only|annual Water stays|annual progress stays|the drawer names|clicking an open month|annual gaps open|a drawer belongs/,
  globalSetup: undefined,
  globalTeardown: undefined,
  use: { ...fullConfig.use, timezoneId: 'UTC', trace: 'off', actionTimeout: 12000 },
});
