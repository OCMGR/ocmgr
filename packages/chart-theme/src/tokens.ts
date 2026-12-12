/**
 * The web app's design tokens that a chart draws with, in one place.
 *
 * `apps/web/src/theme.css` is where the app declares them for Tailwind, and
 * `apps/web/test/chart-tokens.test.ts` reads that file and fails when a value
 * here and a value there disagree. Every chart surface — the Vega charts the
 * app draws in the browser, the SVG and PNG the server renders for Home, the
 * Reports screen and `run_report`, and the style `get_metric` hands an MCP
 * client — reads these through `chartTokens`, `chartConfig` and `chartStyle`,
 * so the generated charts cannot drift from the screens through somebody
 * retyping a hex.
 *
 * Only what a chart needs is here. Change the app's palette in theme.css and
 * here together; the test says so if one is missed.
 */
export const appColours = {
  light: {
    ground: '#FFFFFF',
    ink: '#111111',
    muted: '#6B6B6B',
    faint: '#CCCCCC',
    rule: '#E5E5E5',
    wash: '#F2F2F2',
    panel: '#FAFAFA',
    accent: '#FF2D8A',
    accentText: '#C91C68',
    /** Past periods in a column chart; the current period is full `accent` (DESIGN.md, charts). */
    accentTint: '#F6C6DA',
  },
  dark: {
    ground: '#141414',
    ink: '#EDEDED',
    muted: '#9A9A9A',
    faint: '#565656',
    rule: '#2A2A2A',
    wash: '#222222',
    panel: '#191919',
    accent: '#FF2D8A',
    accentText: '#FF2D8A',
    accentTint: '#5A1F3A',
  },
} as const;

/** theme.css `--font-sans` and `--font-mono`, verbatim. */
export const appFonts = {
  sans: 'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
  mono: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
} as const;

/**
 * What the server's rasteriser draws with. A PNG is drawn where none of the
 * platform faces in `appFonts.sans` exist, so the image names faces the
 * runtime image installs (the Dockerfile's fonts-inter, fonts-dejavu-core and
 * fonts-jetbrains-mono): Inter is the open face nearest the system UI fonts the
 * app is read in, DejaVu is the fallback that is always there.
 */
export const rasterFonts = {
  sans: 'Inter, "DejaVu Sans", sans-serif',
  mono: '"JetBrains Mono", "DejaVu Sans Mono", monospace',
} as const;

/** theme.css `--radius-*`, in pixels. `xs` is Tailwind's own 2px (`rounded-t-xs` on a bar). */
export const appRadii = { xs: 2, kbd: 3, chip: 4, control: 6, panel: 8 } as const;

/** theme.css `--text-*` sizes a chart uses, in pixels. */
export const appText = { cap: 11, fine: 12, base: 13, row: 14, title: 15 } as const;
