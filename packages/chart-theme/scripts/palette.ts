/**
 * Derive the chart palette from the product's one accent, and print the checks.
 *
 *   pnpm --filter @ocmgr/chart-theme palette
 *
 * Nothing imports this at runtime. It is the working that derives the hexes in
 * `src/index.ts`, kept so that the next person can change one input — the
 * accent, a target luminance, a hue — and get a new palette with the same
 * guarantees, rather than a new palette with none. The guarantees themselves
 * are asserted against the *exported* palette in `test/palette.test.ts`, so
 * this script drifting cannot make the shipped colours wrong; it can only make
 * this file wrong, which the last section prints loudly.
 *
 * The two rules the six categorical series are built to:
 *
 *  1. **Greyscale.** Adjacent series differ by at least 0.15 in relative
 *     luminance, so the palette survives a monochrome print, a projector with
 *     the colour turned down, and the reader who is simply looking at a
 *     screenshot in a dark room.
 *  2. **Deuteranopia.** Every pair is more than ΔE 20 apart *after* being put
 *     through a dichromat's eyes. This is the rule that decides the palette,
 *     because it removes the obvious answer: a deuteranope sees #FF2D8A as a
 *     warm mid grey, so the neutral series cannot also be a mid grey:
 *     #8C8C8C would be nearly the same colour as the accent to a deuteranope.
 *     The neutral is pale on paper and dark on the dark ground for that reason
 *     and no other.
 */
import {
  atLuminance,
  chroma,
  contrast,
  deltaEDeuteranope,
  deuteranope,
  deuteranopePairs,
  hue,
  luminance,
  luminanceGaps,
  MIN_ADJACENT_LUMINANCE_GAP,
  MIN_DEUTERANOPE_DELTA_E,
  mix,
} from '../src/colour.js';
import { chartTokens, darkPalettes, palettes, TEAM_FILL } from '../src/index.js';
import { appColours } from '../src/tokens.js';

/** The app's own tokens: the accent is the same pink on both grounds. */
const ACCENT = appColours.light.accent;
const INK = appColours.light.ink;
const PAPER = appColours.light.ground;
const DARK_GROUND = appColours.dark.ground;
const DARK_INK = appColours.dark.ink;
const H = hue(ACCENT);

/** The three hues that are not the accent, and the luminance each is fixed at. */
const VIOLET = atLuminance(265, 0.1, 0.38);
const TEAL = atLuminance(210, 0.1, 0.13);
const GOLD = atLuminance(92, 0.14, 0.8);
/** The neutral, at the two luminances a deuteranope can tell from the accent. */
const GREY_PALE = atLuminance(H, 0.006, 0.62);
const GREY_DARK = atLuminance(H, 0.008, 0.06);
/** The diverging scale's cool end, put at the accent's own luminance. */
const COOL = atLuminance(233, 0.075, luminance(ACCENT));
const COOL_DARK_ARM = atLuminance(233, 0.11, luminance(ACCENT));

const lightCategorical = [ACCENT, INK, VIOLET, TEAL, GOLD, GREY_PALE];
const darkCategorical = [ACCENT, DARK_INK, VIOLET, TEAL, GOLD, GREY_DARK];
const ramp = (from: string, to: string) => [0, 0.2, 0.4, 0.6, 0.8, 1].map((t) => mix(from, to, t));
const lightSequential = ramp(PAPER, ACCENT);
const darkSequential = ramp(DARK_GROUND, ACCENT);
const fan = (ground: string, cool: string, warm: string) => [
  cool,
  mix(ground, cool, 0.5),
  ground,
  mix(ground, warm, 0.5),
  warm,
];
const lightDiverging = fan(PAPER, COOL, ACCENT);
const darkDiverging = fan(DARK_GROUND, COOL_DARK_ARM, ACCENT);

const pad = (s: string, n: number) => s.padEnd(n);
const num = (n: number, d = 3) => n.toFixed(d).padStart(d + 3);

function report(name: string, series: readonly string[], ground: string): boolean {
  console.log(`\n${name}  (ground ${ground})`);
  console.log(`  ${pad('hex', 10)}${pad('Y', 8)}${pad('contrast', 10)}deuteranope sees`);
  for (const hex of series)
    console.log(
      `  ${pad(hex, 10)}${num(luminance(hex))}  ${num(contrast(hex, ground), 2).padEnd(8)}${deuteranope(hex)}`,
    );
  let failures = 0;
  console.log(`  greyscale — adjacent gaps, bar ${MIN_ADJACENT_LUMINANCE_GAP}`);
  for (const { pair, gap } of luminanceGaps(series)) {
    const ok = gap >= MIN_ADJACENT_LUMINANCE_GAP;
    if (!ok) failures += 1;
    console.log(`    ${ok ? 'ok  ' : 'FAIL'} ${pad(pair, 22)}${num(gap)}`);
  }
  const pairs = deuteranopePairs(series).sort((a, b) => a.dE - b.dE);
  console.log(`  deuteranopia — pairwise ΔE76, bar ${MIN_DEUTERANOPE_DELTA_E} (worst five)`);
  for (const { pair, dE } of pairs.slice(0, 5)) {
    const ok = dE > MIN_DEUTERANOPE_DELTA_E;
    if (!ok) failures += 1;
    console.log(`    ${ok ? 'ok  ' : 'FAIL'} ${pad(pair, 22)}${num(dE, 1)}`);
  }
  const worstGrey = series
    .flatMap((a, i) =>
      series
        .slice(i + 1)
        .map((b) => [`${a} · ${b}`, Math.abs(luminance(a) - luminance(b))] as const),
    )
    .sort((a, b) => a[1] - b[1])[0];
  console.log(`  closest two in greyscale overall: ${worstGrey?.[0]} ${num(worstGrey?.[1] ?? 0)}`);
  console.log(`  => ${failures === 0 ? 'all checks pass' : `${failures} FAILURES`}`);
  return failures === 0;
}

function evenness(name: string, ramp: readonly string[]): void {
  console.log(`\n${name}`);
  for (const [i, hex] of ramp.entries()) {
    const prev = ramp[i - 1];
    console.log(
      `  ${pad(hex, 10)}t=${(i / (ramp.length - 1)).toFixed(1)}  Y ${num(luminance(hex))}  ΔY ${num(prev === undefined ? 0 : Math.abs(luminance(hex) - luminance(prev)))}`,
    );
  }
  console.log('  (mixed in OKLab: in sRGB the same ramp bunches four steps into the top third)');
}

console.log(
  `accent ${ACCENT}  OKLCh hue ${hue(ACCENT).toFixed(1)}°  chroma ${chroma(ACCENT).toFixed(3)}  Y ${luminance(ACCENT).toFixed(3)}`,
);
console.log(`a deuteranope sees the accent as ${deuteranope(ACCENT)} — a warm mid grey.`);

const ok = [
  report('categorical · light', lightCategorical, PAPER),
  report('categorical · dark', darkCategorical, DARK_GROUND),
].every(Boolean);

evenness('sequential · light  (white → accent)', lightSequential);
evenness('sequential · dark   (ground → accent)', darkSequential);

console.log('\ndiverging · light  (cool ↔ white ↔ accent)');
console.log(
  `  arms balanced to ${Math.abs(luminance(COOL) - luminance(ACCENT)).toFixed(4)} in Y; ΔE to a deuteranope ${deltaEDeuteranope(COOL, ACCENT).toFixed(1)}`,
);
console.log(`  ${lightDiverging.join(' ')}`);
console.log('diverging · dark   (cool ↔ ground ↔ accent)');
console.log(
  `  arms balanced to ${Math.abs(luminance(COOL_DARK_ARM) - luminance(ACCENT)).toFixed(4)} in Y; ΔE to a deuteranope ${deltaEDeuteranope(COOL_DARK_ARM, ACCENT).toFixed(1)}`,
);
console.log(`  ${darkDiverging.join(' ')}`);

console.log(
  `\nteam fill stays ${TEAM_FILL} (Y ${luminance(TEAM_FILL).toFixed(3)}), hatched, never a series.`,
);

const derived = {
  light: { categorical: lightCategorical, sequential: lightSequential, diverging: lightDiverging },
  dark: { categorical: darkCategorical, sequential: darkSequential, diverging: darkDiverging },
  tokens: {
    light: { link: ACCENT, context: lightSequential[2] },
    dark: { link: ACCENT, context: darkSequential[2] },
  },
};
const shipped = {
  light: palettes,
  dark: darkPalettes,
  tokens: {
    light: { link: chartTokens.light.link, context: chartTokens.light.context },
    dark: { link: chartTokens.dark.link, context: chartTokens.dark.context },
  },
};
console.log('\nderived here:');
console.log(JSON.stringify(derived, null, 2));
const matches = JSON.stringify(derived) === JSON.stringify(shipped);
console.log(
  matches
    ? '\nsrc/index.ts matches this derivation.'
    : `\nsrc/index.ts DIFFERS from this derivation — it ships:\n${JSON.stringify(shipped, null, 2)}`,
);
process.exitCode = ok && matches ? 0 : 1;
