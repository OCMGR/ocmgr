/**
 * What an MCP client is told to draw with is what the app draws with: the
 * style is read from the same tokens and palettes, never typed beside them.
 */
import { expect, it } from 'vitest';
import {
  appColours,
  appFonts,
  chartConfig,
  chartStyle,
  darkPalettes,
  palettes,
  themedSpec,
} from '../src/index.js';

it('hands a client the app colours, fonts and palettes for both schemes', () => {
  const style = chartStyle();
  for (const [scheme, palette] of [
    ['light', palettes],
    ['dark', darkPalettes],
  ] as const) {
    expect(style[scheme].background).toBe(appColours[scheme].ground);
    expect(style[scheme].text).toBe(appColours[scheme].ink);
    expect(style[scheme].rule).toBe(appColours[scheme].rule);
    expect(style[scheme].accent).toBe(appColours[scheme].accent);
    expect(style[scheme].accent_tint).toBe(appColours[scheme].accentTint);
    expect(style[scheme].series).toEqual(palette.categorical);
    expect(style[scheme].series[0]).toBe(appColours[scheme].accent);
  }
  expect(style.fonts).toEqual(appFonts);
  expect(style).not.toHaveProperty('vega_lite_config');
  expect(chartStyle({ vega: true }).vega_lite_config).toEqual({
    light: chartConfig('light'),
    dark: chartConfig('dark'),
  });
});

it('draws in the app font stack unless a renderer names its own faces', () => {
  expect(chartConfig().font).toBe(appFonts.sans);
  expect(chartConfig().text.font).toBe(appFonts.mono);
  const raster = { sans: 'Inter, sans-serif', mono: 'JetBrains Mono, monospace' };
  const spec = themedSpec({ mark: 'bar' }, [], 'light', 'categorical', 100, 100, raster);
  expect((spec.config as ReturnType<typeof chartConfig>).font).toBe(raster.sans);
});

it('rules value axes only, solid, in the app rule colour', () => {
  for (const scheme of ['light', 'dark'] as const) {
    const config = chartConfig(scheme);
    expect(config.axis.grid).toBe(false);
    expect(config.axisQuantitative.grid).toBe(true);
    expect(config.axis.gridColor).toBe(appColours[scheme].rule);
    expect(config.axis).not.toHaveProperty('gridDash');
    expect(config.axisX.domainColor).toBe(appColours[scheme].rule);
    expect(config.axis.titleFontWeight).toBe('normal');
  }
});
