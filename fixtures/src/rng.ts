/**
 * Seeded PRNG for the fixture generator. sfc32 seeded through a 128-bit string
 * hash, so `Rng.from('7')` and `Rng.from(7)` are the same stream and any label
 * derives an independent substream. Nothing here touches Math.random.
 */

function cyrb128(str: string): [number, number, number, number] {
  let h1 = 1779033703;
  let h2 = 3144134277;
  let h3 = 1013904242;
  let h4 = 2773480762;
  for (let i = 0; i < str.length; i += 1) {
    const k = str.charCodeAt(i);
    h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
    h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
    h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
    h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
  }
  h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
  h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
  h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
  h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
  return [(h1 ^ h2 ^ h3 ^ h4) >>> 0, (h2 ^ h1) >>> 0, (h3 ^ h1) >>> 0, (h4 ^ h1) >>> 0];
}

export class Rng {
  private a: number;
  private b: number;
  private c: number;
  private d: number;
  private readonly seedLabel: string;

  private constructor(seed: string) {
    this.seedLabel = seed;
    const [a, b, c, d] = cyrb128(seed);
    this.a = a;
    this.b = b;
    this.c = c;
    this.d = d;
    // Warm up so nearby seeds diverge.
    for (let i = 0; i < 12; i += 1) this.next();
  }

  static from(seed: number | string): Rng {
    return new Rng(String(seed));
  }

  /** An independent stream for `label`, deterministic in (seed, label). */
  fork(label: string): Rng {
    return new Rng(`${this.seedLabel}/${label}`);
  }

  /** Uniform in [0, 1). */
  next(): number {
    this.a >>>= 0;
    this.b >>>= 0;
    this.c >>>= 0;
    this.d >>>= 0;
    let t = (this.a + this.b) | 0;
    this.a = this.b ^ (this.b >>> 9);
    this.b = (this.c + (this.c << 3)) | 0;
    this.c = (this.c << 21) | (this.c >>> 11);
    this.d = (this.d + 1) | 0;
    t = (t + this.d) | 0;
    this.c = (this.c + t) | 0;
    return (t >>> 0) / 4294967296;
  }

  /** Uniform integer in [lo, hi] inclusive. */
  int(lo: number, hi: number): number {
    return lo + Math.floor(this.next() * (hi - lo + 1));
  }

  chance(p: number): boolean {
    return this.next() < p;
  }

  pick<T>(items: readonly T[]): T {
    if (items.length === 0) throw new Error('pick from empty array');
    return items[Math.floor(this.next() * items.length)] as T;
  }

  /** Pick by relative weight. */
  weighted<T>(items: readonly (readonly [T, number])[]): T {
    let total = 0;
    for (const [, w] of items) total += w;
    let r = this.next() * total;
    for (const [item, w] of items) {
      r -= w;
      if (r < 0) return item;
    }
    return (items[items.length - 1] as readonly [T, number])[0];
  }

  /** Standard normal via Box–Muller. */
  normal(): number {
    let u = 0;
    while (u === 0) u = this.next();
    const v = this.next();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }

  logNormal(mu: number, sigma: number): number {
    return Math.exp(mu + sigma * this.normal());
  }

  /** Fisher–Yates, in place, returns the array. */
  shuffle<T>(items: T[]): T[] {
    for (let i = items.length - 1; i > 0; i -= 1) {
      const j = Math.floor(this.next() * (i + 1));
      const t = items[i] as T;
      items[i] = items[j] as T;
      items[j] = t;
    }
    return items;
  }

  /** 64-bit value as 16 lowercase hex characters. */
  hex64(): string {
    const hi = Math.floor(this.next() * 4294967296);
    const lo = Math.floor(this.next() * 4294967296);
    return hi.toString(16).padStart(8, '0') + lo.toString(16).padStart(8, '0');
  }

  digits(n: number): string {
    let s = '';
    for (let i = 0; i < n; i += 1) s += String(this.int(0, 9));
    return s;
  }
}

/**
 * Zipf sampler over ranks 0..n-1 with exponent `s`: P(rank i) ∝ 1/(i+1)^s.
 * Cumulative table built once; sampling is a binary search.
 */
export class Zipf {
  private readonly cumulative: Float64Array;

  constructor(
    readonly n: number,
    readonly s: number,
  ) {
    if (n <= 0) throw new Error('Zipf needs n > 0');
    this.cumulative = new Float64Array(n);
    let acc = 0;
    for (let i = 0; i < n; i += 1) {
      acc += 1 / (i + 1) ** s;
      this.cumulative[i] = acc;
    }
  }

  sample(rng: Rng): number {
    const total = this.cumulative[this.n - 1] as number;
    const r = rng.next() * total;
    let lo = 0;
    let hi = this.n - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((this.cumulative[mid] as number) < r) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
}

/** Flip `bits` distinct random bits of a 16-hex-char hash. */
export function perturbHex64(hex: string, bits: number, rng: Rng): string {
  if (bits <= 0) return hex;
  const nibbles = hex.split('').map((c) => Number.parseInt(c, 16));
  const chosen = new Set<number>();
  while (chosen.size < Math.min(bits, 64)) chosen.add(rng.int(0, 63));
  for (const bit of chosen) {
    const idx = bit >> 2;
    nibbles[idx] = (nibbles[idx] as number) ^ (1 << (bit & 3));
  }
  return nibbles.map((n) => n.toString(16)).join('');
}
