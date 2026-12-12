/**
 * Avatar normalisers: the 64-bit dHash the `avatar` signal compares and the
 * default/letter/identicon detector that keeps shared placeholder art out of
 * it.
 *
 * Both halves are pure: decoding an image is I/O and lives in
 * `@ocmgr/engine`, which hands the already-decoded pixels to these
 * functions. Nothing here ever sees a URL fetch, a file or a clock.
 *
 * Why the detector matters more than the hash. `avatar` is an *anchor* worth
 * +4.0 near, and a workspace where two hundred people never changed their
 * Slack avatar shares one image between all of them. An undetected default is
 * therefore not a weak signal, it is a wrong one: it would auto-link strangers.
 * The engine writes `avatar_kind` for those and deliberately writes no
 * `avatar_hash`, so there is nothing for a later reader to compare even if the
 * kind observation is somehow lost.
 */

/**
 * `photo` is the only kind the `avatar` signal and the `avatar_band` blocking
 * key will use; every other kind is placeholder art shared between people.
 *
 * The three non-photo kinds behave identically downstream — they are told apart
 * only so the operator can see *why* an avatar was excluded. A letter avatar
 * that happens to be mirror-symmetric ("O", "M") is reported as `identicon`;
 * that is cosmetic, not a defect.
 */
export const AVATAR_KINDS = ['photo', 'default', 'identicon', 'letter'] as const;
export type AvatarKind = (typeof AVATAR_KINDS)[number];

/** dHash sample grid: one extra column, because each bit compares a pair. */
export const DHASH_WIDTH = 9;
export const DHASH_HEIGHT = 8;

/** Edge of the square RGB thumbnail `classifyAvatarPixels` expects. */
export const CLASSIFY_SIZE = 16;

/** A stored `avatar_hash`: 64 bits as 16 lowercase hex characters. */
export function isAvatarHash(value: string): boolean {
  return /^[0-9a-f]{16}$/.test(value);
}

/**
 * Difference hash: for each row, one bit per adjacent pair, set when the left
 * sample is brighter than the right. Row-major, most significant bit first, so
 * the first hex character carries the first four comparisons of the top row.
 *
 * A gradient rather than absolute levels, which is what makes it survive the
 * rescaling, recompression and mild colour shifts the same portrait picks up
 * on its way through Slack's and GitHub's CDNs. `core.blocking.avatarBands`
 * splits the result into four 16-bit bands, so hashes within Hamming distance
 * 3 are guaranteed to meet as candidates.
 *
 * @param gray one luma sample per grid cell, `width * height` of them, 0–255
 */
export function dhash64(
  gray: ArrayLike<number>,
  width = DHASH_WIDTH,
  height = DHASH_HEIGHT,
): string {
  if (gray.length !== width * height) {
    throw new RangeError(`dhash64: expected ${width * height} samples, got ${gray.length}`);
  }
  const bits = (width - 1) * height;
  if (bits !== 64) throw new RangeError(`dhash64: ${width}x${height} yields ${bits} bits, not 64`);
  let out = '';
  let nibble = 0;
  let filled = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width - 1; x += 1) {
      const left = gray[y * width + x] as number;
      const right = gray[y * width + x + 1] as number;
      nibble = (nibble << 1) | (left > right ? 1 : 0);
      filled += 1;
      if (filled === 4) {
        out += nibble.toString(16);
        nibble = 0;
        filled = 0;
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Default detection by URL
// ---------------------------------------------------------------------------

/** Gravatar's generated fallbacks, by the `d`/`default` parameter it names them with. */
const GRAVATAR_GENERATED: Readonly<Record<string, AvatarKind>> = {
  identicon: 'identicon',
  retro: 'identicon',
  robohash: 'identicon',
  monsterid: 'identicon',
  wavatar: 'identicon',
  mp: 'default',
  mm: 'default',
  blank: 'default',
  initials: 'letter',
};

/** `d=…` is only decisive when `f=y` forces it; otherwise the person may have a real image. */
function gravatarKind(url: URL): AvatarKind | null {
  const d = (url.searchParams.get('d') ?? url.searchParams.get('default') ?? '').toLowerCase();
  const forced = (url.searchParams.get('f') ?? url.searchParams.get('forcedefault') ?? '')
    .toLowerCase()
    .startsWith('y');
  // The all-zero hash is Gravatar's documented "no such user", forced or not.
  if (/^\/avatar\/0{32,}/.test(url.pathname)) return 'default';
  if (!forced) return null;
  return GRAVATAR_GENERATED[d] ?? 'default';
}

/**
 * Placeholder avatars a URL alone identifies, or `null` when only the pixels
 * can tell. Called on the URL the source gave *and* on the URL a redirect
 * chain ended at: Gravatar answers "this address has no avatar" with a 302 to
 * whatever `d=` names, which for a Slack export is Slack's own `ava_00NN`
 * default.
 */
export function defaultAvatarFromUrl(raw: string): AvatarKind | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  const path = url.pathname.toLowerCase();
  if (host === 'gravatar.com' || host.endsWith('.gravatar.com')) return gravatarKind(url);
  // Slack's stock avatars, served from its static host rather than the user CDN.
  if (host.endsWith('slack-edge.com') && /\/avatars(-teams)?\/ava_/.test(path)) return 'default';
  if (host.endsWith('slack-edge.com') && path.includes('/default_')) return 'default';
  // Discourse renders initials server-side under a stable path.
  if (path.includes('/letter_avatar/') || path.includes('/letter_avatar_proxy/')) return 'letter';
  if (host === 'ui-avatars.com' || host.endsWith('.ui-avatars.com')) return 'letter';
  if (host === 'avatar.vercel.sh' || host === 'avatars.dicebear.com' || host === 'api.dicebear.com')
    return 'identicon';
  return null;
}

// ---------------------------------------------------------------------------
// Default detection by pixels
// ---------------------------------------------------------------------------

/** Colour quantisation for the distinct-colour count: 4 bits per channel. */
function quantise(r: number, g: number, b: number): number {
  return ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
}

function luma(r: number, g: number, b: number): number {
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

/**
 * Luma detail: distinct 5-bit brightness levels above which the image is a
 * photograph, and the share of adjacent pixel pairs that differ at all.
 *
 * Gating on distinct *colour* count alone would exclude black-and-white
 * portraits. A greyscale photo has r≈g≈b, so 4-bit-per-channel quantisation
 * gives it at most sixteen distinct colours: the same count as a flat graphic,
 * for the opposite reason. Detail separates the two and survives desaturation.
 *
 * Measured on 47 avatars sampled across the four kinds (nearest-neighbour 16×16
 * thumbnails): generated art sits at 1–8 levels and 0.00–0.27 texture,
 * photographs at 12–31 and 0.22–0.85, greyscale portraits included. The gates
 * are placed in that gap, and either one alone is enough to call a photograph —
 * an image with photographic local variation is a photograph whatever its
 * palette.
 */
const LUMA_LEVEL_LIMIT = 10;
const TEXTURE_LIMIT = 0.35;
/** Adjacent-pixel luma difference that counts as detail rather than a flat fill. */
const TEXTURE_DELTA = 4;
/** Mean absolute luma difference across the vertical axis that still reads as mirrored. */
const SYMMETRY_TOLERANCE = 6;

export interface AvatarPixelStats {
  /** Distinct 12-bit colours in the thumbnail. */
  colours: number;
  /** Distinct 5-bit luma levels: detail that desaturation cannot hide. */
  levels: number;
  /** Share of 4-neighbour pixel pairs whose luma differs at all. */
  texture: number;
  /** Mean |luma(x) − luma(width−1−x)|, 0 for a perfect mirror. */
  symmetry: number;
  /** Share of pixels not the single most common colour. */
  foreground: number;
  /** Whether any non-background pixel touches the border. */
  foregroundTouchesEdge: boolean;
}

/** The measurements `classifyAvatarPixels` decides on; exported so tests can explain a verdict. */
export function avatarPixelStats(rgb: ArrayLike<number>, size = CLASSIFY_SIZE): AvatarPixelStats {
  if (rgb.length !== size * size * 3) {
    throw new RangeError(`avatarPixelStats: expected ${size * size * 3} bytes, got ${rgb.length}`);
  }
  const counts = new Map<number, number>();
  const levels = new Set<number>();
  const lumas = new Float64Array(size * size);
  for (let i = 0; i < size * size; i += 1) {
    const r = rgb[i * 3] as number;
    const g = rgb[i * 3 + 1] as number;
    const b = rgb[i * 3 + 2] as number;
    const q = quantise(r, g, b);
    counts.set(q, (counts.get(q) ?? 0) + 1);
    const l = luma(r, g, b);
    lumas[i] = l;
    levels.add(Math.floor(l) >> 3);
  }
  let background = 0;
  let backgroundCount = 0;
  for (const [q, n] of counts) {
    if (n > backgroundCount) {
      background = q;
      backgroundCount = n;
    }
  }
  let symmetry = 0;
  let touches = false;
  let varied = 0;
  let pairs = 0;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const here = lumas[y * size + x] as number;
      symmetry += Math.abs(here - (lumas[y * size + (size - 1 - x)] as number));
      if (x + 1 < size) {
        pairs += 1;
        if (Math.abs(here - (lumas[y * size + x + 1] as number)) > TEXTURE_DELTA) varied += 1;
      }
      if (y + 1 < size) {
        pairs += 1;
        if (Math.abs(here - (lumas[(y + 1) * size + x] as number)) > TEXTURE_DELTA) varied += 1;
      }
      if (x !== 0 && x !== size - 1 && y !== 0 && y !== size - 1) continue;
      const i = y * size + x;
      const q = quantise(rgb[i * 3] as number, rgb[i * 3 + 1] as number, rgb[i * 3 + 2] as number);
      if (q !== background) touches = true;
    }
  }
  const pixels = size * size;
  return {
    colours: counts.size,
    levels: levels.size,
    texture: pairs === 0 ? 0 : varied / pairs,
    symmetry: symmetry / pixels,
    foreground: (pixels - backgroundCount) / pixels,
    foregroundTouchesEdge: touches,
  };
}

/**
 * Classify a decoded avatar thumbnail.
 *
 * Detail decides first, and generously: anything with the brightness range or
 * the local variation of a photograph is one. Only what is left — flat fills
 * with a handful of brightness levels — is sorted into the placeholder kinds.
 * The asymmetry is deliberate. Calling a placeholder a photo costs precision,
 * which the anchor weight makes expensive; calling a photo a placeholder costs
 * one identity's worth of recall on a signal it might not have needed.
 *
 * A shared *company logo* — flat, few levels, often symmetric — lands in the
 * placeholder net, and that is wanted rather than tolerated: the fixture models
 * it as a trap precisely because dozens of colleagues use one image, and it
 * must never become an anchor either. The same net catches a bespoke flat
 * mascot, which is a real recall cost and the price of the rule.
 */
export function classifyAvatarPixels(rgb: ArrayLike<number>, size = CLASSIFY_SIZE): AvatarKind {
  const s = avatarPixelStats(rgb, size);
  if (s.levels > LUMA_LEVEL_LIMIT || s.texture > TEXTURE_LIMIT) return 'photo';
  if (s.levels <= 1) return 'default';
  if (s.symmetry <= SYMMETRY_TOLERANCE) return 'identicon';
  if (s.foreground >= 0.03 && s.foreground <= 0.5 && !s.foregroundTouchesEdge) return 'letter';
  return 'default';
}

export interface ClassifyAvatarInput {
  /** The URL the source served, before redirects. */
  url: string;
  /** Where the redirect chain ended, when it moved. */
  finalUrl?: string;
  /** `size × size` RGB, row-major; omitted when the image could not be decoded. */
  rgb?: ArrayLike<number>;
  size?: number;
}

/** URL evidence first (it is exact), then the pixels. */
export function classifyAvatar(input: ClassifyAvatarInput): AvatarKind {
  const fromUrl =
    defaultAvatarFromUrl(input.finalUrl ?? input.url) ??
    (input.finalUrl === undefined ? null : defaultAvatarFromUrl(input.url));
  if (fromUrl !== null) return fromUrl;
  if (input.rgb === undefined) return 'photo';
  return classifyAvatarPixels(input.rgb, input.size ?? CLASSIFY_SIZE);
}
