import { describe, expect, it } from 'vitest';
import { avatarBands } from '../../src/blocking.js';
import {
  avatarPixelStats,
  CLASSIFY_SIZE,
  classifyAvatar,
  classifyAvatarPixels,
  DHASH_HEIGHT,
  DHASH_WIDTH,
  defaultAvatarFromUrl,
  dhash64,
  isAvatarHash,
} from '../../src/normalise/avatar.js';
import { hammingHex } from '../../src/normalise/similarity.js';

/** A 9×8 luma grid from a function of (x, y). */
function grid(f: (x: number, y: number) => number): Uint8Array {
  const out = new Uint8Array(DHASH_WIDTH * DHASH_HEIGHT);
  for (let y = 0; y < DHASH_HEIGHT; y += 1) {
    for (let x = 0; x < DHASH_WIDTH; x += 1) out[y * DHASH_WIDTH + x] = f(x, y);
  }
  return out;
}

/** A size×size RGB thumbnail from a function of (x, y) → [r, g, b]. */
function thumb(
  f: (x: number, y: number) => readonly [number, number, number],
  size = CLASSIFY_SIZE,
): Uint8Array {
  const out = new Uint8Array(size * size * 3);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const [r, g, b] = f(x, y);
      const i = (y * size + x) * 3;
      out[i] = r;
      out[i + 1] = g;
      out[i + 2] = b;
    }
  }
  return out;
}

describe('dhash64', () => {
  it('is 16 lowercase hex characters and a valid avatar_hash', () => {
    const h = dhash64(grid((x, y) => (x * 17 + y * 31) % 256));
    expect(h).toMatch(/^[0-9a-f]{16}$/);
    expect(isAvatarHash(h)).toBe(true);
  });

  it('sets no bits for a flat image and every bit for a left-to-right ramp down', () => {
    expect(dhash64(grid(() => 128))).toBe('0000000000000000');
    expect(dhash64(grid((x) => 255 - x * 20))).toBe('ffffffffffffffff');
  });

  it('is invariant to a uniform brightness shift, which is the point of a gradient hash', () => {
    const base = grid((x, y) => 40 + ((x * 23 + y * 13) % 120));
    const brighter = grid((x, y) => 40 + ((x * 23 + y * 13) % 120) + 30);
    expect(dhash64(brighter)).toBe(dhash64(base));
  });

  it('moves a small number of bits for a small change, so near-duplicates stay near', () => {
    const base = grid((x, y) => (x * 29 + y * 7) % 256);
    const nudged = grid((x, y) => ((x * 29 + y * 7) % 256) + (x === 4 && y === 2 ? 90 : 0));
    const d = hammingHex(dhash64(base), dhash64(nudged));
    expect(d).toBeGreaterThan(0);
    expect(d).toBeLessThanOrEqual(4);
  });

  it('produces bands core can block on', () => {
    expect(avatarBands(dhash64(grid((x, y) => (x * 11 + y * 5) % 256)))).toHaveLength(4);
  });

  it('rejects a grid that is not 9×8', () => {
    expect(() => dhash64(new Uint8Array(64))).toThrow(RangeError);
    expect(() => dhash64(new Uint8Array(64), 8, 8)).toThrow(/not 64/);
  });
});

describe('defaultAvatarFromUrl', () => {
  it("names Slack's stock avatars, which a Gravatar 302 lands on", () => {
    expect(
      defaultAvatarFromUrl('https://a.slack-edge.com/df10d/img/avatars/ava_0002-192.png'),
    ).toBe('default');
    expect(
      defaultAvatarFromUrl('https://a.slack-edge.com/80588/img/avatars-teams/ava_0012-88.png'),
    ).toBe('default');
  });

  it('leaves a real Slack upload alone', () => {
    expect(
      defaultAvatarFromUrl('https://avatars.slack-edge.com/2021-03-02/abc_512.png'),
    ).toBeNull();
  });

  it('reads a forced Gravatar fallback, and only a forced one', () => {
    const base = 'https://secure.gravatar.com/avatar/9f2c1a?s=192';
    expect(defaultAvatarFromUrl(`${base}&d=identicon&f=y`)).toBe('identicon');
    expect(defaultAvatarFromUrl(`${base}&d=mp&f=y`)).toBe('default');
    // Unforced: the address may well have a real image behind it.
    expect(defaultAvatarFromUrl(`${base}&d=identicon`)).toBeNull();
  });

  it("treats Gravatar's all-zero hash as a default", () => {
    expect(
      defaultAvatarFromUrl('https://www.gravatar.com/avatar/00000000000000000000000000000000'),
    ).toBe('default');
  });

  it('names Discourse letter avatars and the initials services', () => {
    expect(defaultAvatarFromUrl('https://forum.example.com/letter_avatar/jane/120/3_2.png')).toBe(
      'letter',
    );
    expect(defaultAvatarFromUrl('https://ui-avatars.com/api/?name=Jane+Doe')).toBe('letter');
  });

  it('says nothing about a GitHub avatar, which serves photos and identicons at one URL', () => {
    expect(defaultAvatarFromUrl('https://avatars.githubusercontent.com/u/1234?v=4')).toBeNull();
  });

  it('is not fooled by a lookalike hostname', () => {
    expect(defaultAvatarFromUrl('https://gravatar.com.evil.test/avatar/0000?d=mp&f=y')).toBeNull();
    expect(defaultAvatarFromUrl('not a url')).toBeNull();
  });
});

describe('classifyAvatarPixels', () => {
  it('calls a solid fill a default', () => {
    expect(classifyAvatarPixels(thumb(() => [30, 90, 200]))).toBe('default');
  });

  it('calls a mirror-symmetric two-colour block drawing an identicon', () => {
    // Blocks, not a per-pixel pattern: a GitHub identicon is a 5×5 grid, and at
    // this thumbnail size that is three pixels a cell. A per-pixel checkerboard
    // has the local variation of a photograph and is rightly called one.
    const on = (x: number, y: number) => {
      const col = Math.floor((x < 8 ? x : 15 - x) / 3);
      return (col * 7 + Math.floor(y / 3) * 3) % 5 < 2;
    };
    const px = classifyAvatarPixels(thumb((x, y) => (on(x, y) ? [64, 96, 160] : [240, 240, 240])));
    expect(px).toBe('identicon');
  });

  it('calls a centred asymmetric glyph on a flat ground a letter', () => {
    // An "L": a vertical stroke plus a foot, touching no edge.
    const px = classifyAvatarPixels(
      thumb((x, y) => {
        const stroke = x >= 5 && x <= 6 && y >= 4 && y <= 11;
        const foot = y >= 10 && y <= 11 && x >= 5 && x <= 10;
        return stroke || foot ? [255, 255, 255] : [200, 60, 60];
      }),
    );
    expect(px).toBe('letter');
  });

  it('calls a many-toned image a photo, which is what protects real portraits', () => {
    const px = classifyAvatarPixels(
      thumb((x, y) => [(x * 13 + y * 7) % 256, (x * 29 + y * 17) % 256, (x * 5 + y * 41) % 256]),
    );
    expect(px).toBe('photo');
  });

  it('reports the measurements behind a verdict', () => {
    const s = avatarPixelStats(thumb(() => [10, 10, 10]));
    expect(s).toEqual({
      colours: 1,
      levels: 1,
      texture: 0,
      symmetry: 0,
      foreground: 0,
      foregroundTouchesEdge: false,
    });
  });

  it('calls a greyscale portrait a photo, which the colour count alone did not', () => {
    // r=g=b means at most sixteen distinct 12-bit colours however detailed the
    // image is, so colour count alone would classify a black-and-white
    // headshot as a flat graphic. Detail must decide instead.
    const px = classifyAvatarPixels(
      thumb((x, y) => {
        const v = (Math.sin(x / 2.1) + Math.sin(y / 1.7) + 2) * 60;
        return [v, v, v];
      }),
    );
    expect(px).toBe('photo');
    const s = avatarPixelStats(
      thumb((x, y) => {
        const v = (Math.sin(x / 2.1) + Math.sin(y / 1.7) + 2) * 60;
        return [v, v, v];
      }),
    );
    expect(s.colours).toBeLessThanOrEqual(16);
    expect(s.levels).toBeGreaterThan(10);
  });

  it('rejects a thumbnail of the wrong size', () => {
    expect(() => avatarPixelStats(new Uint8Array(10))).toThrow(RangeError);
  });
});

describe('classifyAvatar', () => {
  it('prefers the URL a redirect chain ended at over the one the source served', () => {
    expect(
      classifyAvatar({
        url: 'https://secure.gravatar.com/avatar/9f2c1a?s=192&d=https%3A%2F%2Fa.slack-edge.com',
        finalUrl: 'https://a.slack-edge.com/df10d/img/avatars/ava_0002-192.png',
        // Pixels that would otherwise read as a photograph.
        rgb: thumb((x, y) => [(x * 13) % 256, (y * 29) % 256, (x * y * 7) % 256]),
      }),
    ).toBe('default');
  });

  it('falls back to the pixels when no URL is decisive', () => {
    expect(
      classifyAvatar({
        url: 'https://avatars.githubusercontent.com/u/9?v=4',
        rgb: thumb(() => [12, 34, 56]),
      }),
    ).toBe('default');
  });

  it('assumes a photo when the image could not be decoded', () => {
    expect(classifyAvatar({ url: 'https://example.test/a.png' })).toBe('photo');
  });
});
