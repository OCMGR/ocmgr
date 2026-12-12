import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { chartConfig } from '../packages/chart-theme/src/index.js';
import { DEFAULT_REPORTS } from '../packages/engine/src/default-reports.js';
import { METRIC_RECIPES } from '../packages/engine/src/metrics/recipes.js';
import { HOME_METRICS, metricReportSql } from '../packages/engine/src/metrics/reports.js';

it('keeps the distributed skill recipes byte-identical to the engine source', () => {
  for (const [name, sql] of Object.entries(METRIC_RECIPES)) {
    expect(
      readFileSync(
        new URL(
          `../deploy/claude-plugin/skills/community-metrics/sql/${name}.sql`,
          import.meta.url,
        ),
        'utf8',
      ),
      name,
    ).toBe(sql);
  }
});

it('keeps the artifact theme identical to the server export theme', () => {
  const themes = JSON.parse(
    readFileSync(
      new URL('../deploy/claude-plugin/skills/community-dashboards/theme.json', import.meta.url),
      'utf8',
    ),
  );
  for (const theme of ['light', 'dark'] as const)
    for (const palette of ['categorical', 'sequential', 'diverging'] as const)
      expect(themes[theme][palette]).toEqual(chartConfig(theme, palette));
});

it('keeps every executable Home default exactly on the shared compiler', () => {
  expect(DEFAULT_REPORTS.map((r) => r.key).sort()).toEqual(Object.keys(HOME_METRICS).sort());
  for (const report of DEFAULT_REPORTS)
    expect(report.sql, report.key).toBe(
      metricReportSql(HOME_METRICS[report.key as keyof typeof HOME_METRICS]),
    );
  const defaults = readFileSync(
    new URL('../packages/engine/src/default-reports.ts', import.meta.url),
    'utf8',
  );
  // Archived versions are equality fingerprints for safe restore, never executable defaults.
  const liveDefinitions = defaults.slice(
    defaults.indexOf('export const DEFAULT_REPORTS'),
    defaults.indexOf('const SUPERSEDED'),
  );
  expect(liveDefinitions).not.toMatch(/from analytics\./);
  expect([...liveDefinitions.matchAll(/sql: metricReportSql\(HOME_METRICS(?:\[|\.)/g)].length).toBe(
    6,
  );
});
