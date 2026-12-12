/** Domains, places and pseudonym vocabulary for the generator. */

export const FREEMAIL: readonly (readonly [string, number])[] = [
  ['gmail.com', 62],
  ['outlook.com', 8],
  ['hotmail.com', 7],
  ['yahoo.com', 6],
  ['icloud.com', 4],
  ['protonmail.com', 3],
  ['proton.me', 2],
  ['fastmail.com', 2],
  ['hey.com', 1],
  ['gmx.de', 1],
  ['yandex.ru', 1],
  ['qq.com', 1],
  ['mail.ru', 1],
  ['me.com', 1],
];

const COMPANY_WORDS_A: readonly string[] = [
  'acme',
  'north',
  'blue',
  'bright',
  'clear',
  'cloud',
  'core',
  'data',
  'deep',
  'ever',
  'fast',
  'first',
  'flux',
  'form',
  'grid',
  'helio',
  'hyper',
  'iron',
  'kite',
  'lumen',
  'meta',
  'nimbus',
  'nova',
  'open',
  'orbit',
  'peak',
  'pixel',
  'quant',
  'river',
  'sky',
  'solid',
  'spark',
  'stack',
  'stream',
  'sun',
  'swift',
  'terra',
  'true',
  'vector',
  'wave',
  'zen',
];

const COMPANY_WORDS_B: readonly string[] = [
  'labs',
  'works',
  'soft',
  'ware',
  'tech',
  'systems',
  'logic',
  'base',
  'wind',
  'forge',
  'field',
  'stone',
  'point',
  'line',
  'shift',
  'scale',
  'loop',
  'byte',
  'bit',
  'node',
];

const TLDS: readonly (readonly [string, number])[] = [
  ['com', 60],
  ['io', 20],
  ['dev', 6],
  ['co', 5],
  ['org', 4],
  ['co.uk', 3],
  ['de', 2],
];

/** ~800 distinct corporate domains, deterministic, roughly ordered by plausibility. */
export function corporateDomains(n = 800): Array<{ domain: string; company: string }> {
  const out: Array<{ domain: string; company: string }> = [];
  const seen = new Set<string>();
  let tldIdx = 0;
  const tldCycle: string[] = [];
  for (const [tld, w] of TLDS) for (let i = 0; i < w; i += 1) tldCycle.push(tld);
  for (let round = 0; out.length < n; round += 1) {
    for (const a of COMPANY_WORDS_A) {
      for (const b of COMPANY_WORDS_B) {
        if (out.length >= n) break;
        const stem = round === 0 ? `${a}${b}` : `${a}${b}${round}`;
        const tld = tldCycle[tldIdx % tldCycle.length] as string;
        tldIdx += 1;
        const domain = `${stem}.${tld}`;
        if (seen.has(domain)) continue;
        seen.add(domain);
        const company = `${a[0]?.toUpperCase()}${a.slice(1)}${b[0]?.toUpperCase()}${b.slice(1)}`;
        out.push({ domain, company });
      }
    }
  }
  return out;
}

export interface Place {
  city: string;
  country: string;
}

export const PLACES: readonly (readonly [Place, number])[] = [
  [{ city: 'London', country: 'United Kingdom' }, 10],
  [{ city: 'San Francisco', country: 'United States' }, 9],
  [{ city: 'New York', country: 'United States' }, 8],
  [{ city: 'Berlin', country: 'Germany' }, 6],
  [{ city: 'Bangalore', country: 'India' }, 6],
  [{ city: 'Toronto', country: 'Canada' }, 4],
  [{ city: 'Seattle', country: 'United States' }, 4],
  [{ city: 'Amsterdam', country: 'Netherlands' }, 3],
  [{ city: 'Paris', country: 'France' }, 3],
  [{ city: 'Sydney', country: 'Australia' }, 3],
  [{ city: 'Austin', country: 'United States' }, 3],
  [{ city: 'Stockholm', country: 'Sweden' }, 2],
  [{ city: 'Warsaw', country: 'Poland' }, 2],
  [{ city: 'Tokyo', country: 'Japan' }, 2],
  [{ city: 'Singapore', country: 'Singapore' }, 2],
  [{ city: 'São Paulo', country: 'Brazil' }, 2],
  [{ city: 'Lagos', country: 'Nigeria' }, 2],
  [{ city: 'Madrid', country: 'Spain' }, 2],
  [{ city: 'Dublin', country: 'Ireland' }, 2],
  [{ city: 'Lisbon', country: 'Portugal' }, 1],
  [{ city: 'Melbourne', country: 'Australia' }, 1],
  [{ city: 'Chicago', country: 'United States' }, 2],
  [{ city: 'Boston', country: 'United States' }, 2],
  [{ city: 'Denver', country: 'United States' }, 1],
  [{ city: 'Manchester', country: 'United Kingdom' }, 1],
  [{ city: 'Edinburgh', country: 'United Kingdom' }, 1],
  [{ city: 'Munich', country: 'Germany' }, 1],
  [{ city: 'Zurich', country: 'Switzerland' }, 1],
  [{ city: 'Vancouver', country: 'Canada' }, 1],
  [{ city: 'Seoul', country: 'South Korea' }, 1],
  [{ city: 'Tel Aviv', country: 'Israel' }, 1],
  [{ city: 'Cairo', country: 'Egypt' }, 1],
  [{ city: 'Nairobi', country: 'Kenya' }, 1],
  [{ city: 'Buenos Aires', country: 'Argentina' }, 1],
  [{ city: 'Mexico City', country: 'Mexico' }, 1],
  [{ city: 'Kyiv', country: 'Ukraine' }, 1],
  [{ city: 'Prague', country: 'Czechia' }, 1],
  [{ city: 'Helsinki', country: 'Finland' }, 1],
  [{ city: 'Oslo', country: 'Norway' }, 1],
  [{ city: 'Copenhagen', country: 'Denmark' }, 1],
];

export const PSEUDONYM_A: readonly string[] = [
  'cosmic',
  'quiet',
  'lazy',
  'brave',
  'silent',
  'neon',
  'rusty',
  'salty',
  'sleepy',
  'turbo',
  'pixel',
  'shadow',
  'crimson',
  'frozen',
  'hidden',
  'lucky',
  'wandering',
  'electric',
  'ancient',
  'binary',
  'velvet',
  'iron',
  'glass',
  'paper',
  'midnight',
  'solar',
  'lunar',
  'hollow',
  'grumpy',
  'nimble',
];

export const PSEUDONYM_B: readonly string[] = [
  'fox',
  'otter',
  'panda',
  'raven',
  'wizard',
  'ninja',
  'badger',
  'walrus',
  'falcon',
  'llama',
  'kraken',
  'penguin',
  'gopher',
  'ferret',
  'moose',
  'lobster',
  'sparrow',
  'yak',
  'heron',
  'newt',
  'coder',
  'hacker',
  'nomad',
  'pirate',
  'monk',
  'ghost',
  'robot',
  'sloth',
  'viking',
  'sensei',
];
