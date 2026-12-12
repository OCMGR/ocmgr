import { writeFileSync } from 'node:fs';
import { METRIC_RECIPES } from '../packages/engine/src/metrics/recipes.js';

for (const [name, sql] of Object.entries(METRIC_RECIPES)) {
  writeFileSync(
    new URL(`../deploy/claude-plugin/skills/community-metrics/sql/${name}.sql`, import.meta.url),
    sql,
  );
}
