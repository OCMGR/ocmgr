import { defineConfig } from 'playwright/test';
export default defineConfig({
  testDir: '.',
  testMatch: 'operations.visual.ts',
  workers: 1,
  outputDir: '../screenshots/operations-diffs',
  snapshotPathTemplate: '{testDir}/baselines/{arg}{ext}',
  use: {
    viewport: { width: 1440, height: 900 },
    colorScheme: 'light',
    reducedMotion: 'reduce',
    timezoneId: 'UTC',
    locale: 'en-GB',
  },
  expect: {
    toHaveScreenshot: { animations: 'disabled', maxDiffPixelRatio: 0.0003, threshold: 0.2 },
  },
});
