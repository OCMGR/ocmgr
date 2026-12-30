/**
 * Person-name normalisation: NFKC, casefold, strip punctuation and emoji,
 * transliterate to ASCII, drop honorifics and generational suffixes, token sort.
 *
 * Two outputs matter downstream:
 * - `nameKey`: sorted tokens joined by a space (`smith john`). Order-insensitive so
 *   "Smith, John" and "John Smith" meet. Used for the `name_key` blocking key.
 * - `namePhoneticKey`: metaphone(last token) + first initial (`SM0j`). Used for the
 *   `name_phon` blocking key; catches spelling variants.
 */

import { metaphone } from './phonetic.js';
import { jaroWinkler } from './similarity.js';
import { boundMarkRuns } from './suffix.js';
import { transliterate } from './transliterate.js';
import { wordsWithSuffixes } from './words.js';

/** Leading titles `nameTokens` drops. Exported for the key-forms golden test. */
export const HONORIFICS: ReadonlySet<string> = new Set([
  'mr',
  'mrs',
  'ms',
  'miss',
  'mx',
  'dr',
  'prof',
  'sir',
  'dame',
  'lord',
  'lady',
  'rev',
  'fr',
  'hon',
]);

/** Trailing generational and post-nominal suffixes `nameTokens` drops. */
export const NAME_SUFFIXES: ReadonlySet<string> = new Set([
  'jr',
  'sr',
  'ii',
  'iii',
  'iv',
  'phd',
  'md',
  'esq',
  'mba',
  'cpa',
]);

/**
 * The suffixes also read with periods inside. Not the generational ones: people
 * write "Petrov I.V." and "Smith, J.R." for a surname and initials, and reading
 * those as IV and Jr would leave two different people with the same one word.
 */
const DOTTED_CREDENTIALS: ReadonlySet<string> = new Set(['phd', 'md', 'mba', 'cpa']);

/** Common English nickname → canonical given name. Symmetric lookups go via `sameGivenName`. */
export const NICKNAMES: Readonly<Record<string, string>> = {
  bob: 'robert',
  bobby: 'robert',
  rob: 'robert',
  robbie: 'robert',
  bill: 'william',
  billy: 'william',
  will: 'william',
  willy: 'william',
  liam: 'william',
  dick: 'richard',
  rick: 'richard',
  ricky: 'richard',
  rich: 'richard',
  richie: 'richard',
  jim: 'james',
  jimmy: 'james',
  jamie: 'james',
  jack: 'john',
  johnny: 'john',
  jon: 'jonathan',
  mike: 'michael',
  mikey: 'michael',
  mick: 'michael',
  dave: 'david',
  davey: 'david',
  chris: 'christopher',
  kit: 'christopher',
  topher: 'christopher',
  tom: 'thomas',
  tommy: 'thomas',
  tony: 'anthony',
  ant: 'anthony',
  steve: 'stephen',
  stevie: 'stephen',
  dan: 'daniel',
  danny: 'daniel',
  matt: 'matthew',
  matty: 'matthew',
  andy: 'andrew',
  drew: 'andrew',
  joe: 'joseph',
  joey: 'joseph',
  ed: 'edward',
  eddie: 'edward',
  ted: 'edward',
  teddy: 'edward',
  ned: 'edward',
  ben: 'benjamin',
  benny: 'benjamin',
  sam: 'samuel',
  sammy: 'samuel',
  alex: 'alexander',
  al: 'alexander',
  sasha: 'alexander',
  nick: 'nicholas',
  nicky: 'nicholas',
  pete: 'peter',
  pat: 'patrick',
  paddy: 'patrick',
  greg: 'gregory',
  ken: 'kenneth',
  kenny: 'kenneth',
  frank: 'francis',
  frankie: 'francis',
  fred: 'frederick',
  freddie: 'frederick',
  harry: 'henry',
  hal: 'henry',
  hank: 'henry',
  charlie: 'charles',
  chuck: 'charles',
  chas: 'charles',
  larry: 'lawrence',
  jerry: 'gerald',
  gerry: 'gerald',
  terry: 'terence',
  tim: 'timothy',
  timmy: 'timothy',
  don: 'donald',
  donny: 'donald',
  ron: 'ronald',
  ronnie: 'ronald',
  ray: 'raymond',
  phil: 'philip',
  vince: 'vincent',
  vinny: 'vincent',
  zach: 'zachary',
  zack: 'zachary',
  josh: 'joshua',
  nate: 'nathan',
  max: 'maximilian',
  leo: 'leonard',
  lenny: 'leonard',
  gabe: 'gabriel',
  raf: 'rafael',
  rafa: 'rafael',
  liz: 'elizabeth',
  lizzie: 'elizabeth',
  beth: 'elizabeth',
  betty: 'elizabeth',
  bess: 'elizabeth',
  eliza: 'elizabeth',
  libby: 'elizabeth',
  kate: 'katherine',
  katie: 'katherine',
  kathy: 'katherine',
  cathy: 'katherine',
  cat: 'katherine',
  kat: 'katherine',
  catherine: 'katherine',
  kathryn: 'katherine',
  peggy: 'margaret',
  meg: 'margaret',
  maggie: 'margaret',
  marge: 'margaret',
  sue: 'susan',
  susie: 'susan',
  suzy: 'susan',
  suzanne: 'susan',
  jen: 'jennifer',
  jenny: 'jennifer',
  jenn: 'jennifer',
  jess: 'jessica',
  jessie: 'jessica',
  becky: 'rebecca',
  becca: 'rebecca',
  debbie: 'deborah',
  deb: 'deborah',
  patty: 'patricia',
  trish: 'patricia',
  tricia: 'patricia',
  vicky: 'victoria',
  vicki: 'victoria',
  tori: 'victoria',
  sandy: 'sandra',
  mandy: 'amanda',
  cindy: 'cynthia',
  chrissy: 'christine',
  tina: 'christina',
  nikki: 'nicole',
  steph: 'stephanie',
  abby: 'abigail',
  abbie: 'abigail',
  gail: 'abigail',
  ali: 'alison',
  allie: 'alison',
  ally: 'alison',
  lexi: 'alexandra',
  annie: 'anne',
  ann: 'anne',
  nan: 'anne',
  ellie: 'eleanor',
  nell: 'eleanor',
  nellie: 'eleanor',
  elle: 'eleanor',
  em: 'emily',
  emmy: 'emily',
  gabby: 'gabriella',
  izzy: 'isabella',
  bella: 'isabella',
  belle: 'isabella',
  jo: 'joanna',
  joanne: 'joanna',
  josie: 'josephine',
  kim: 'kimberly',
  kimberley: 'kimberly',
  lou: 'louise',
  lulu: 'louise',
  mel: 'melissa',
  millie: 'millicent',
  molly: 'mary',
  polly: 'mary',
  mae: 'mary',
  rosie: 'rose',
  rosa: 'rose',
  sally: 'sarah',
  sara: 'sarah',
  sadie: 'sarah',
  terri: 'theresa',
  tess: 'theresa',
  tessa: 'theresa',
  val: 'valerie',
  ginny: 'virginia',
  ginger: 'virginia',
  wendy: 'gwendolyn',
  gwen: 'gwendolyn',
};

/** Canonical given name for nickname lookups (identity when unknown). */
export function canonicalGivenName(token: string): string {
  const t = token.toLowerCase();
  const mapped = NICKNAMES[t];
  if (mapped === undefined) return t;
  // Follow at most one more hop (nathan → nathaniel).
  return NICKNAMES[mapped] ?? mapped;
}

/**
 * Short forms that belong to more than one given name, which `NICKNAMES` (one
 * canonical per nickname) cannot hold: `teddy` is Edward there and Theodore
 * here. Kept apart from `NICKNAMES` because the synthetic fixture draws its
 * nicknames from that table, and a short form is a reading of a name, not a
 * second spelling the fixture should generate.
 */
export const SHARED_SHORT_FORMS: Readonly<Record<string, readonly string[]>> = {
  theodore: ['theo', 'ted', 'teddy', 'teo'],
  theodora: ['theo', 'thea', 'dora', 'teddie'],
  theophilus: ['theo'],
  dorothea: ['thea', 'dora', 'dot'],
};

/**
 * Every name a form reads as under `SHARED_SHORT_FORMS`: the full names it is
 * a short form of, and itself. Two forms are the same given name when these
 * sets meet, which makes the table symmetric over its whole extent: a full
 * name and its short form, and two short forms of one full name (`theo` and
 * `teddy` are both Theodore; `thea` and `dora` both Theodora and Dorothea),
 * which a full-to-short lookup alone would miss.
 */
const SHORT_FORM_READINGS: ReadonlyMap<string, ReadonlySet<string>> = (() => {
  const out = new Map<string, Set<string>>();
  const add = (form: string, full: string): void => {
    const set = out.get(form) ?? new Set<string>([form]);
    set.add(full);
    out.set(form, set);
  };
  for (const [full, shorts] of Object.entries(SHARED_SHORT_FORMS)) {
    add(full, full);
    for (const short of shorts) add(short, full);
  }
  return out;
})();

/** True when two given names are equal, or one is a known nickname of the other. */
export function sameGivenName(a: string, b: string): boolean {
  const la = a.toLowerCase();
  const lb = b.toLowerCase();
  const ca = canonicalGivenName(la);
  const cb = canonicalGivenName(lb);
  if (ca === cb || ca === lb || cb === la) return true;
  const ra = SHORT_FORM_READINGS.get(la);
  const rb = SHORT_FORM_READINGS.get(lb);
  if (ra === undefined || rb === undefined) return false;
  for (const reading of ra) if (rb.has(reading)) return true;
  return false;
}

/** Tokens of a normalised name, honorifics and generational suffixes removed. */
export function nameTokens(raw: string): string[] {
  const s = transliterate(boundMarkRuns(raw).normalize('NFKC'))
    .toLowerCase()
    // Join apostrophes so O'Brien → obrien, D'Angelo → dangelo.
    .replace(/['`]/g, '');
  // "Petrov M.D." can be initials too, so a dotted credential needs two words before it.
  const tokens = wordsWithSuffixes(s, NAME_SUFFIXES, DOTTED_CREDENTIALS, 2);
  let start = 0;
  let end = tokens.length;
  while (start + 1 < end && HONORIFICS.has(tokens[start] as string)) start++;
  while (start + 1 < end && NAME_SUFFIXES.has(tokens[end - 1] as string)) end--;
  return tokens.slice(start, end);
}

/** Normalised display form: tokens in original order, joined by a space. */
export function normaliseName(raw: string): string {
  return nameTokens(raw).join(' ');
}

/** Sorted-token key for blocking; `null` when fewer than `minTokens` tokens. */
export function nameKey(raw: string, minTokens = 2): string | null {
  const tokens = nameTokens(raw);
  if (tokens.length < minTokens) return null;
  return [...tokens].sort().join(' ');
}

/**
 * Phonetic key: metaphone(last token) + first initial. `null` when fewer than two
 * tokens (a single token has no surname to key on).
 */
export function namePhoneticKey(raw: string): string | null {
  const tokens = nameTokens(raw);
  if (tokens.length < 2) return null;
  const last = tokens[tokens.length - 1] as string;
  const first = tokens[0] as string;
  const phon = metaphone(last);
  if (phon.length === 0) return null;
  // The first code point, not the first UTF-16 unit: an astral letter
  // (`𠮷`, Adlam `𞤀`, Osage) is two units, and half of one is not a character.
  const initial = first.codePointAt(0);
  return `${phon}${initial === undefined ? '' : String.fromCodePoint(initial)}`;
}

export type NameMatch = 'equal' | 'similar' | 'different' | 'incomparable';

export interface NameComparison {
  match: NameMatch;
  /** Which similarity rule fired, for the evidence string. */
  reason: string;
  jaroWinkler: number;
  tokensA: string[];
  tokensB: string[];
}

/**
 * Compare two names as the scorer sees them:
 * - `equal`: identical sorted tokens, both sides with two or more tokens.
 * - `similar`: Jaro-Winkler ≥ 0.92 on the token-sorted forms, first names match
 *   via the nickname table with equal surnames, initial + equal surname, or a
 *   lone token equal to (`single_token_equal`) or contained in
 *   (`single_token_in_other`) the other name. A single token equal on both sides
 *   is deliberately *not* `equal`: "Michael" = "Michael" says far less than a
 *   full name, and no `name_key` exists to rarity-scale it (only ≥2-token names
 *   are keyed), so it would otherwise earn the full unscaled weight.
 * - `different`: both names have ≥ 2 tokens and none of the above.
 * - `incomparable`: either side is empty, or a single token that neither matches
 *   nor can safely disagree.
 */
export function compareNames(a: string, b: string, jwThreshold = 0.92): NameComparison {
  const ta = nameTokens(a);
  const tb = nameTokens(b);
  const base = { tokensA: ta, tokensB: tb };
  if (ta.length === 0 || tb.length === 0) {
    return { match: 'incomparable', reason: 'empty', jaroWinkler: 0, ...base };
  }
  const ka = [...ta].sort().join(' ');
  const kb = [...tb].sort().join(' ');
  const jw = jaroWinkler(ka, kb);
  if (ka === kb) {
    if (ta.length >= 2 && tb.length >= 2) {
      return { match: 'equal', reason: 'tokens_equal', jaroWinkler: 1, ...base };
    }
    return { match: 'similar', reason: 'single_token_equal', jaroWinkler: 1, ...base };
  }
  if (jw >= jwThreshold)
    return { match: 'similar', reason: `jw>=${jwThreshold}`, jaroWinkler: jw, ...base };

  const lastA = ta[ta.length - 1] as string;
  const lastB = tb[tb.length - 1] as string;
  const firstA = ta[0] as string;
  const firstB = tb[0] as string;
  if (ta.length >= 2 && tb.length >= 2 && lastA === lastB) {
    if (sameGivenName(firstA, firstB)) {
      return { match: 'similar', reason: 'nickname', jaroWinkler: jw, ...base };
    }
    if (
      (firstA.length === 1 && firstB.startsWith(firstA)) ||
      (firstB.length === 1 && firstA.startsWith(firstB))
    ) {
      return { match: 'similar', reason: 'initial+last', jaroWinkler: jw, ...base };
    }
    return { match: 'different', reason: 'first_differs', jaroWinkler: jw, ...base };
  }
  if (ta.length >= 2 && tb.length >= 2) {
    return { match: 'different', reason: 'tokens_differ', jaroWinkler: jw, ...base };
  }
  // A single-token name that happens to equal one token of the other is weak evidence.
  if (ta.length === 1 || tb.length === 1) {
    const single = ta.length === 1 ? firstA : firstB;
    const other = ta.length === 1 ? tb : ta;
    if (other.includes(single)) {
      return { match: 'similar', reason: 'single_token_in_other', jaroWinkler: jw, ...base };
    }
  }
  return { match: 'incomparable', reason: 'single_token', jaroWinkler: jw, ...base };
}
