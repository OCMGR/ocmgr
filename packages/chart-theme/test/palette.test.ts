/**
 * The palette's two promises, asserted against what the package actually
 * exports rather than against a list of hexes.
 *
 * A test that hardcodes `#FF2D8A` proves that somebody typed the same string
 * twice. These re-run the checks — relative luminance, and CIE ΔE after a
 * deuteranopia simulation — so that changing a colour either keeps the promise
 * or fails here, and `scripts/palette.ts` stays a convenience rather than the
 * thing the guarantee depends on.
 */
import { describe, expect, it } from 'vitest';
import {
  contrast,
  deltaEDeuteranope,
  deuteranopePairs,
  luminance,
  luminanceGaps,
  MIN_ADJACENT_LUMINANCE_GAP,
  MIN_DEUTERANOPE_DELTA_E,
  toOklab,
} from '../src/colour.js';
import { chartConfig, chartTokens, darkPalettes, palettes, TEAM_FILL } from '../src/index.js';

const ACCENT = '#FF2D8A';
const themes = [
  { name: 'light', palette: palettes, tokens: chartTokens.light },
  { name: 'dark', palette: darkPalettes, tokens: chartTokens.dark },
] as const;

describe.each(themes)('$name categorical series', ({ palette, tokens }) => {
  const series = palette.categorical;

  it('is six', () => {
    expect(series).toHaveLength(6);
  });

  it('survives greyscale: adjacent series differ in relative luminance', () => {
    const tooClose = luminanceGaps(series).filter(({ gap }) => gap < MIN_ADJACENT_LUMINANCE_GAP);
    expect(tooClose, 'these two series would be one colour in a monochrome print').toEqual([]);
  });

  it('survives deuteranopia: no two series are confusable', () => {
    const confusable = deuteranopePairs(series).filter(({ dE }) => dE <= MIN_DEUTERANOPE_DELTA_E);
    expect(confusable, 'these two series arrive the same to a deuteranope').toEqual([]);
  });

  it('carries on its own ground', () => {
    // 1.2:1 is not a contrast requirement, it is a "this is not the
    // background" requirement: the fifth and sixth series are pale by
    // construction, because a six-way greyscale ladder has nowhere else to put
    // them, and the chart theme draws them as fills rather than hairlines.
    const invisible = series.filter((hex) => contrast(hex, tokens.background) < 1.2);
    expect(invisible).toEqual([]);
  });
});

describe('the accent is the one highlight', () => {
  it('leads the light categorical scale and is the light link', () => {
    expect(palettes.categorical[0]).toBe(ACCENT);
    expect(chartTokens.light.link).toBe(ACCENT);
  });

  it('ends the light sequential ramp and the warm arm of the diverging scale', () => {
    expect(palettes.sequential.at(-1)).toBe(ACCENT);
    expect(palettes.diverging.at(-1)).toBe(ACCENT);
  });

  it('stays the same pink on the dark ground, as the app keeps it', () => {
    // A lighter tint here would read as a second highlight beside the app's own.
    expect(chartTokens.dark.link).toBe(ACCENT);
    expect(luminance(chartTokens.dark.link)).toBe(luminance(ACCENT));
    expect(darkPalettes.categorical[0]).toBe(chartTokens.dark.link);
    expect(darkPalettes.sequential.at(-1)).toBe(chartTokens.dark.link);
  });

  it('keeps no blue or purple hypertext colour anywhere', () => {
    const everything = [
      ...palettes.categorical,
      ...palettes.sequential,
      ...palettes.diverging,
      ...darkPalettes.categorical,
      ...darkPalettes.sequential,
      ...darkPalettes.diverging,
      ...Object.values(chartTokens.light),
      ...Object.values(chartTokens.dark),
    ];
    expect(everything).not.toContain('#0000EE');
    expect(everything).not.toContain('#551A8B');
    expect(everything).not.toContain('#6B75FF');
  });
});

describe.each(themes)('$name sequential ramp', ({ palette, tokens }) => {
  const ramp = palette.sequential;

  it('starts on the ground and ends on the highlight', () => {
    expect(ramp[0]).toBe(tokens.background);
    expect(ramp.at(-1)).toBe(tokens.link);
  });

  it('steps monotonically', () => {
    const ys = ramp.map(luminance);
    const rising = ys.every((y, i) => i === 0 || y > (ys[i - 1] ?? 0));
    const falling = ys.every((y, i) => i === 0 || y < (ys[i - 1] ?? 1));
    expect(rising || falling, `not monotonic: ${ys.map((y) => y.toFixed(2)).join(' ')}`).toBe(true);
  });

  it('steps evenly to the eye, which is what OKLab buys', () => {
    /*
     * Measured in OKLab's own lightness, not in WCAG luminance: Y is a physical
     * quantity and is wildly non-uniform near black, so an evenly-spaced ramp
     * has Y steps that differ by an order of magnitude at the dark end. The
     * claim being made is perceptual, so it is checked perceptually. The light
     * ramp mixed in sRGB lands at 2.14 (its middle goes flat and then lurches);
     * the same ramp in OKLab is 1.25, and the dark one 1.02. The residual 1.25
     * is gamut clipping — the red channel is already at 255 for the whole top
     * half of a white→#FF2D8A ramp — and not something a colour space fixes.
     */
    const ls = ramp.map((hex) => toOklab(hex).L);
    const steps = ls.slice(1).map((l, i) => Math.abs(l - (ls[i] ?? 0)));
    expect(Math.max(...steps) / Math.min(...steps)).toBeLessThan(1.35);
  });
});

describe.each(themes)('$name diverging scale', ({ palette, tokens }) => {
  const scale = palette.diverging;

  it('is cool ↔ ground ↔ accent', () => {
    expect(scale).toHaveLength(5);
    expect(scale[2]).toBe(tokens.background);
    expect(scale.at(-1)).toBe(tokens.link);
  });

  it('balances its arms, so neither end is the heavy one', () => {
    const cool = scale[0] ?? '';
    const warm = scale.at(-1) ?? '';
    expect(Math.abs(luminance(cool) - luminance(warm))).toBeLessThan(0.02);
  });

  it('keeps the two arms apart to a deuteranope', () => {
    expect(deltaEDeuteranope(scale[0] ?? '', scale.at(-1) ?? '')).toBeGreaterThan(
      MIN_DEUTERANOPE_DELTA_E,
    );
  });
});

describe('chartConfig', () => {
  it('hands Vega the palette for the theme it was asked for', () => {
    for (const { name, palette } of themes)
      for (const which of ['categorical', 'sequential', 'diverging'] as const) {
        const config = chartConfig(name, which);
        expect(config.range.category).toEqual(palette[which]);
        expect(config.range.diverging).toEqual(palette.diverging);
        // Continuous colour is never interpolated through the series hues.
        expect(config.range.ramp).toEqual(
          which === 'diverging' ? palette.diverging : palette.sequential,
        );
        expect(config.range.heatmap).toEqual(config.range.ramp);
        expect(config.background).toBe(chartTokens[name].background);
        expect(config.mark.color).toBe(chartTokens[name].link);
      }
  });

  it('never draws a series in the ground it is drawn on', () => {
    for (const { name, palette } of themes)
      expect(palette.categorical).not.toContain(chartTokens[name].background);
  });
});

describe('the team fill', () => {
  it('stays the neutral it was, and is in no palette', () => {
    expect(TEAM_FILL).toBe('#D4D4D4');
    expect([...palettes.categorical, ...darkPalettes.categorical]).not.toContain(TEAM_FILL);
  });
});
