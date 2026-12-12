import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chartConfig } from '../packages/chart-theme/src/index.js';

const themes = Object.fromEntries(
  ['light', 'dark'].map((theme) => [
    theme,
    Object.fromEntries(
      ['categorical', 'sequential', 'diverging'].map((palette) => [
        palette,
        chartConfig(
          theme as 'light' | 'dark',
          palette as 'categorical' | 'sequential' | 'diverging',
        ),
      ]),
    ),
  ]),
);
const target = new URL(
  '../deploy/claude-plugin/skills/community-dashboards/theme.json',
  import.meta.url,
);
writeFileSync(
  target,
  execFileSync('pnpm', ['exec', 'biome', 'format', '--stdin-file-path', fileURLToPath(target)], {
    input: `${JSON.stringify(themes, null, 2)}\n`,
  }),
);
