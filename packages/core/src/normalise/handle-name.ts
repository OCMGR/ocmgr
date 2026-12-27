/**
 * Is a handle saying anything the name did not already say?
 *
 * Most handles are built out of the person's name — `johnsmith`, `jsmith`,
 * `j.smith`, `smith`, `smithj` — so for those two the scorer's two independent
 * signals are one fact wearing two hats. Worse, two *different* people who
 * share a name will share the derived handle by construction: 125 of the 130
 * wrong auto-links on the fixture at medium noise are exactly that shape.
 *
 * `classifyHandleStem` compares a handle **stem** (digits and vanity suffixes
 * already stripped by `handleStem`) against a name's tokens and returns how
 * dependent the one is on the other:
 *
 * - `derived` — the stem *is* a template of the name: the tokens concatenated,
 *   first+last, initial+last, last+initial, a single token, or a nickname of
 *   the given name beside the surname (`bobsmith` for Robert Smith).
 * - `partial` — built from name material but not exactly one of those: a
 *   template with something extra on either end, a truncation of one, or a stem
 *   containing a name token.
 * - `independent` — a pseudonym, or anything else the name does not predict.
 *
 * The pattern that matched comes back with the verdict, because the scorer puts
 * it on the review card: "jsmith is initial+last of John Smith" is the whole
 * argument for why the pair needs a third signal.
 *
 * Pure, and no opinion about what the caller should do with the answer.
 */

import {
  HANDLE_MIN_LENGTH,
  handleForms,
  handleStem,
  MAX_HANDLE_FORM_LENGTH,
  normaliseHandle,
} from './handle.js';
import { nameTokens, sameGivenName } from './name.js';
import { romanisedName } from './romanised-name.js';
import { stripTrailingCharacters } from './suffix.js';
import { NON_WORD, transliterate } from './transliterate.js';

export type HandleNameDependence = 'derived' | 'partial' | 'independent';

export interface HandleNameRelation {
  dependence: HandleNameDependence;
  /** The template that matched (`first+last`, `initial+last`, …), or `null`. */
  pattern: string | null;
  /** The stem that was classified. */
  stem: string;
}

/** Shortest name material worth reading as evidence inside a longer stem. */
const MIN_PARTIAL = 4;

interface Candidate {
  pattern: string;
  value: string;
}

/**
 * Every handle a name plausibly generates, most specific first. Order matters
 * only for which pattern is *reported*: two templates that produce the same
 * string are one candidate, and the first name for it wins.
 */
function candidates(tokens: readonly string[]): Candidate[] {
  const out: Candidate[] = [];
  const seen = new Set<string>();
  const push = (pattern: string, value: string): void => {
    if (value.length === 0 || seen.has(value)) return;
    seen.add(value);
    out.push({ pattern, value });
  };
  if (tokens.length === 0) return out;
  const first = tokens[0] as string;
  const last = tokens[tokens.length - 1] as string;
  if (tokens.length >= 2) {
    push('first+last', first + last);
    push('all_tokens', tokens.join(''));
    push('last+first', last + first);
    push('initial+last', first.slice(0, 1) + last);
    push('last+initial', last + first.slice(0, 1));
    push('first+last_initial', first + last.slice(0, 1));
  }
  push('first', first);
  push('last', last);
  for (let i = 1; i < tokens.length - 1; i += 1) push('middle_token', tokens[i] as string);
  return out;
}

function relation(
  dependence: HandleNameDependence,
  pattern: string | null,
  stem: string,
): HandleNameRelation {
  return { dependence, pattern, stem };
}

/**
 * Classify one handle stem against one name. The stem is expected to be the
 * output of `handleStem` — already casefolded, with digits and vanity suffixes
 * removed — but any string is accepted and normalised.
 */
export function classifyHandleStem(stem: string, name: string): HandleNameRelation {
  const s = foldHandle(stem);
  const native = classifyTokens(s, nameTokens(name));
  if (native.dependence === 'derived') return native;
  const romanised = classifyTokens(s, nameTokens(romanisedName(name)));
  return RANK[romanised.dependence] > RANK[native.dependence] ? romanised : native;
}

function classifyTokens(s: string, tokens: string[]): HandleNameRelation {
  const cands = candidates(tokens);
  if (s.length === 0 || cands.length === 0) return relation('independent', null, s);

  for (const c of cands) {
    if (c.value === s) return relation('derived', c.pattern, s);
  }

  // Nicknames: `bobsmith` is as derived from "Robert Smith" as `robertsmith`.
  const first = tokens[0] as string;
  const last = tokens[tokens.length - 1] as string;
  if (tokens.length >= 2 && last.length > 0) {
    if (
      s.length > last.length &&
      s.endsWith(last) &&
      sameGivenName(s.slice(0, -last.length), first)
    )
      return relation('derived', 'nickname+last', s);
    if (s.length > last.length && s.startsWith(last) && sameGivenName(s.slice(last.length), first))
      return relation('derived', 'last+nickname', s);
  }
  if (sameGivenName(s, first)) return relation('derived', 'nickname', s);
  // A clipped name is the name: `theo` for Theodore, `chris` for Christopher,
  // `webe` for Weber. Four characters at least, the
  // length below which `handleStem` refuses to key anything.
  if (s.length >= MIN_PARTIAL && s.length < first.length && first.startsWith(s))
    return relation('derived', 'first_prefix', s);
  if (s.length >= MIN_PARTIAL && s.length < last.length && last.startsWith(s))
    return relation('derived', 'last_prefix', s);

  for (const c of cands) {
    if (c.value.length >= MIN_PARTIAL && (s.startsWith(c.value) || s.endsWith(c.value)))
      return relation('partial', `${c.pattern}+extra`, s);
    if (s.length >= MIN_PARTIAL && c.value.startsWith(s))
      return relation('partial', `${c.pattern}_truncated`, s);
  }
  for (const t of [first, last]) {
    if (t.length >= MIN_PARTIAL && s.includes(t)) return relation('partial', 'contains_token', s);
  }
  return relation('independent', null, s);
}

const RANK: Readonly<Record<HandleNameDependence, number>> = {
  independent: 0,
  partial: 1,
  derived: 2,
};

/**
 * A handle read the way `nameTokens` reads a name: the same transliteration,
 * so `josé` and `łukasz` meet "José" and "Łukasz" as `jose` and `lukasz`
 * rather than as strings no name token can equal.
 */
function foldHandle(s: string): string {
  return transliterate(normaliseHandle(s)).toLowerCase().replace(NON_WORD, '');
}

/**
 * Classify a raw handle against every name an identity carries, keeping the
 * strongest dependence found. One display name in a hundred is a nickname the
 * others are not, and it only takes one to explain the handle.
 *
 * Every form `handleStem` passes through is classified, not just the stem:
 * stripping a suffix can hide name material. The reported `stem` is the stem
 * when the stem is what matched, and otherwise the form that did.
 *
 * A handle too long to compare every form counts as derived from the name, so
 * that a person decides about it.
 */
export function handleNameRelation(handle: string, names: readonly string[]): HandleNameRelation {
  const stem = handleStem(handle) ?? normaliseHandle(handle);
  if (names.length > 0 && normaliseHandle(handle).length > MAX_HANDLE_FORM_LENGTH)
    return relation('derived', 'too_long', stem);
  const stripped = handleForms(handle);
  // The gate also reads through a leading `the` that `handleStem` keeps
  // when nothing separates it (`thetheodore`): keeping it is right for the key,
  // which must not turn Theodore into `odore`, but a handle that is `the` plus
  // the name is still the name. Reading more forms can only make the gate fire
  // more often, never less.
  const unprefixed = stripped
    .filter((f) => f.length > 3 && f.startsWith('the'))
    .map((f) => f.slice(3));
  const forms = [...new Set([stem, ...stripped, ...unprefixed])];
  let best = relation('independent', null, stem);
  for (const form of forms) {
    for (const name of names) {
      const r = classifyHandleStem(form, name);
      if (RANK[r.dependence] > RANK[best.dependence]) best = r;
      if (best.dependence === 'derived') return best;
    }
  }
  return best;
}

/**
 * The digits a platform adds when the handle somebody wanted is taken.
 *
 * `jsmith` and `jsmith2`, `ocmgr_qa_001` and `ocmgr_qa_002`, `ada` and `ada7`:
 * one base, a trailing number on at least one side. `handleStem` strips those
 * digits, which is exactly right for blocking — the two accounts *are* about
 * the same base — and exactly wrong for the handle signal, which then reads two
 * deliberately different handles as one and hands the pair a +3.5 anchor. The
 * suffix is the one piece of evidence a forum offers that these are two
 * accounts rather than one, and inside a single population it is what the
 * *second* person to want `jsmith` ends up with.
 *
 * True when both handles normalise to the same base after stripping **one**
 * trailing run of digits, the base is at least `HANDLE_MIN_LENGTH`, and at
 * least one side carries digits:
 *
 * - `jsmith` / `jsmith2` → true; `jsmith` / `jsmith22` → true; `jsmith2` /
 *   `jsmith3` → true; `jsmith` / `jsmith_2` → true (the underscore is not part
 *   of a normalised handle).
 * - `jsmith` / `jsmith` → false: nothing distinguishes them, so there is
 *   nothing here to doubt.
 * - `ab1` / `ab2` → false: a two-character base is not an identity, and
 *   `handleStem` would have refused it too.
 * - `x2y` / `x3y` → false: the digits are not a suffix, they are the handle.
 *
 * Pure, and says nothing about what it means — `score.ts` decides that, and
 * only for two accounts in one population.
 */
export function numberedHandleSiblings(a: string, b: string): boolean {
  const na = normaliseHandle(a);
  const nb = normaliseHandle(b);
  if (na.length === 0 || nb.length === 0) return false;
  const base = (s: string): string => stripTrailingCharacters(s, '0123456789');
  const ba = base(na);
  const bb = base(nb);
  if (ba !== bb || ba.length < HANDLE_MIN_LENGTH) return false;
  // One of them has to be the *sibling*: two identical handles are one handle.
  return na !== nb && (na.length > ba.length || nb.length > bb.length);
}
