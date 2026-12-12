/**
 * The colour maths the palette is derived with, and the two checks it is held
 * to. Kept beside the palette so the test can re-run the checks against whatever
 * the palette happens to be — a test that hardcodes hexes proves only that
 * somebody typed the same string twice.
 *
 * Three spaces are in play and each is here for one reason:
 *
 *  - **Relative luminance** (WCAG's Y) answers "does this survive a greyscale
 *    print, or a screen somebody has turned the colour off on".
 *  - **OKLab** is where interpolation happens. A white→pink ramp mixed in sRGB
 *    bunches its steps at the light end and goes muddy through the middle;
 *    mixed in OKLab the steps are even to the eye, which is the whole job of a
 *    sequential scale.
 *  - **CIE Lab** is where difference is measured, after the colours have been
 *    put through a dichromat's eyes.
 */

export type Rgb = readonly [number, number, number];

const clamp01 = (n: number): number => (n < 0 ? 0 : n > 1 ? 1 : n);

export function hexToRgb(hex: string): Rgb {
  const h = hex.replace('#', '');
  const n = Number.parseInt(
    h.length === 3
      ? h
          .split('')
          .map((c) => c + c)
          .join('')
      : h,
    16,
  );
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

export function rgbToHex([r, g, b]: Rgb): string {
  const byte = (n: number) =>
    Math.round(clamp01(n) * 255)
      .toString(16)
      .padStart(2, '0');
  return `#${byte(r)}${byte(g)}${byte(b)}`.toUpperCase();
}

const toLinear = (c: number): number => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toSrgb = (c: number): number =>
  c <= 0.0031308 ? c * 12.92 : 1.055 * clamp01(c) ** (1 / 2.4) - 0.055;

export const linearise = ([r, g, b]: Rgb): Rgb => [toLinear(r), toLinear(g), toLinear(b)];
export const delinearise = ([r, g, b]: Rgb): Rgb => [toSrgb(r), toSrgb(g), toSrgb(b)];

/** WCAG relative luminance, 0 (black) to 1 (white). */
export function luminance(hex: string): number {
  const [r, g, b] = linearise(hexToRgb(hex));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Contrast ratio, for reporting what a series can and cannot be drawn as. */
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

// --- OKLab -----------------------------------------------------------------

export type Oklab = { L: number; a: number; b: number };

export function linearToOklab([r, g, b]: Rgb): Oklab {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return {
    L: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    a: 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    b: 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  };
}

export function oklabToLinear({ L, a, b }: Oklab): Rgb {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

export const toOklab = (hex: string): Oklab => linearToOklab(linearise(hexToRgb(hex)));
export const fromOklab = (lab: Oklab): string => rgbToHex(delinearise(oklabToLinear(lab)));

/** True when the OKLab colour lands inside sRGB without being clipped. */
export function inGamut(lab: Oklab): boolean {
  return oklabToLinear(lab).every((c) => c >= -0.0005 && c <= 1.0005);
}

/** Mix two colours in OKLab, so `t` moves the eye by equal amounts. */
export function mix(a: string, b: string, t: number): string {
  const x = toOklab(a);
  const y = toOklab(b);
  return fromOklab({
    L: x.L + (y.L - x.L) * t,
    a: x.a + (y.a - x.a) * t,
    b: x.b + (y.b - x.b) * t,
  });
}

/** OKLCh, because a hue and a chroma are what a palette is actually chosen in. */
export const chroma = (hex: string): number => {
  const { a, b } = toOklab(hex);
  return Math.hypot(a, b);
};
export const hue = (hex: string): number => {
  const { a, b } = toOklab(hex);
  return ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360;
};
export function fromLch(L: number, c: number, h: number): Oklab {
  const rad = (h * Math.PI) / 180;
  return { L, a: c * Math.cos(rad), b: c * Math.sin(rad) };
}

/**
 * The colour at `h`/`c` whose relative luminance is `target`.
 *
 * OKLab's own L is not WCAG luminance — a pure yellow and a pure blue at the
 * same OKLab L are four stops apart in Y — so the ladder is built by solving
 * for Y rather than by picking OKLab lightnesses and hoping. Chroma backs off
 * when the hue cannot hold it at that lightness, which is why the deep teal is
 * less saturated than the mid one rather than being silently clipped into a
 * different colour.
 */
export function atLuminance(h: number, c: number, target: number): string {
  let best = '#000000';
  for (let attempt = 0; attempt < 24; attempt += 1) {
    const chromaTry = c * (1 - attempt / 24);
    let lo = 0;
    let hi = 1;
    let hex = '';
    let ok = false;
    for (let i = 0; i < 40; i += 1) {
      const mid = (lo + hi) / 2;
      const lab = fromLch(mid, chromaTry, h);
      hex = fromOklab(lab);
      if (inGamut(lab)) ok = true;
      if (luminance(hex) < target) lo = mid;
      else hi = mid;
    }
    best = hex;
    if (
      ok &&
      inGamut(fromLch((lo + hi) / 2, chromaTry, h)) &&
      Math.abs(luminance(hex) - target) < 0.002
    )
      return hex;
  }
  return best;
}

// --- CIE Lab, and a dichromat's eyes ---------------------------------------

const WHITE: Rgb = [0.95047, 1, 1.08883];

export function linearToLab([r, g, b]: Rgb): Oklab {
  const xyz: Rgb = [
    0.4124564 * r + 0.3575761 * g + 0.1804375 * b,
    0.2126729 * r + 0.7151522 * g + 0.072175 * b,
    0.0193339 * r + 0.119192 * g + 0.9503041 * b,
  ];
  const f = (t: number) => (t > 216 / 24389 ? Math.cbrt(t) : (841 / 108) * t + 4 / 29);
  const [fx, fy, fz] = [f(xyz[0] / WHITE[0]), f(xyz[1] / WHITE[1]), f(xyz[2] / WHITE[2])];
  return { L: 116 * fy - 16, a: 500 * (fx - fy), b: 200 * (fy - fz) };
}

/**
 * Viénot, Brettel & Mollon (1999), on linear RGB: what a deuteranope sees.
 *
 * Deuteranopia is the common one (about 1 man in 16 has a red-green deficiency,
 * and this is the larger half of it), and it is the case that punishes a palette
 * built by picking hues off a wheel: the missing M cone collapses the red-green
 * axis, so two colours that differ only along it arrive identical.
 */
export function deuteranope(hex: string): string {
  const [r, g, b] = linearise(hexToRgb(hex));
  const L = 17.8824 * r + 43.5161 * g + 4.11935 * b;
  const S = 0.0299566 * r + 0.184309 * g + 1.46709 * b;
  // The M cone's own response is not computed, because it is the thing that is
  // missing: a deuteranope's M is reconstructed from L and S, which is the
  // whole of the simulation.
  const m = 0.494207 * L + 1.24827 * S;
  return rgbToHex(
    delinearise([
      0.080944 * L - 0.130504 * m + 0.116721 * S,
      -0.0102485 * L + 0.0540194 * m - 0.113615 * S,
      -0.000365294 * L - 0.00412163 * m + 0.693513 * S,
    ]),
  );
}

/** CIE76 ΔE. Coarse, and coarse is the point: the bar is "not confusable". */
export function deltaE(a: string, b: string): number {
  const x = linearToLab(linearise(hexToRgb(a)));
  const y = linearToLab(linearise(hexToRgb(b)));
  return Math.hypot(x.L - y.L, x.a - y.a, x.b - y.b);
}

/** ΔE between two colours *as a deuteranope sees them*. */
export const deltaEDeuteranope = (a: string, b: string): number =>
  deltaE(deuteranope(a), deuteranope(b));

// --- the two checks --------------------------------------------------------

/** Adjacent series must be this far apart in relative luminance. */
export const MIN_ADJACENT_LUMINANCE_GAP = 0.15;
/** Any two series must be this far apart through a deuteranope's eyes. */
export const MIN_DEUTERANOPE_DELTA_E = 20;

export function luminanceGaps(series: readonly string[]): { pair: string; gap: number }[] {
  return series.slice(1).map((hex, i) => ({
    pair: `${series[i] ?? ''} → ${hex}`,
    gap: Math.abs(luminance(hex) - luminance(series[i] ?? '#000000')),
  }));
}

export function deuteranopePairs(series: readonly string[]): { pair: string; dE: number }[] {
  const out: { pair: string; dE: number }[] = [];
  for (let i = 0; i < series.length; i += 1)
    for (let j = i + 1; j < series.length; j += 1)
      out.push({
        pair: `${series[i] ?? ''} · ${series[j] ?? ''}`,
        dE: deltaEDeuteranope(series[i] ?? '', series[j] ?? ''),
      });
  return out;
}
