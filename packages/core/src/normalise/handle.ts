/**
 * Handle stemming for the `handle_stem` blocking key and the handle signal.
 *
 * `@Jane_Doe-dev99` → `janedoe`: casefold, strip a leading `@`, drop every
 * non-alphanumeric, then repeatedly strip trailing digits and the suffixes
 * `hq`, `official`, `codes`, `tech` (`dev` only after a separator, a camelCase
 * boundary or a digit; and, after a separator or a camelCase boundary, `io`,
 * `eng`, `app`, `code`, and a leading `the`) until nothing changes. Stems shorter
 * than `minLength` (default 4) are too common to block on and return `null`.
 */

import { boundMarkRuns, stripTrailingCharacters } from './suffix.js';
import { NON_WORD, stripCombiningDiacritics } from './transliterate.js';

/**
 * Vanity suffixes `handleStem` strips wherever they end the handle: no common
 * name ends in them, so `jdoehq` and `jdoe_hq` are both `jdoe`. `dev` is one
 * too, with one condition (see {@link NAME_ENDING_SUFFIXES}).
 */
export const HANDLE_SUFFIXES: readonly string[] = ['official', 'dev', 'hq', 'codes', 'tech'];

/**
 * Suffixes in {@link HANDLE_SUFFIXES} that common names also end in, so they
 * are stripped from inside a word only after a digit (`jdoe2dev`). `dev` ends
 * Sukhdev, Vasudev, Jaidev, Kuldev, Mahadev and Baldev: stripping it read
 * `vasudev` and `vasu` as one handle and left `jaidev` too short to block on.
 * `jdoe-dev`, `JDoeDev` and `jdoe42dev` still stem to `jdoe`; `jdoedev` stays
 * whole, which costs one blocking key for that spelling and nothing else.
 */
export const NAME_ENDING_SUFFIXES: readonly string[] = ['dev'];

/**
 * Vanity suffixes stripped only when a separator precedes them: `jsmith-io`,
 * `jsmith.eng`, `acme_app`, `jsmith-code`. Names end in them — `io` is
 * Antonio, Mario and Emilio, `eng` Zheng, Cheng and Deng, `app` Knapp — and
 * stripping them from a word would make `antonio` and `anton` one handle and
 * hide the name from the review gate. The separator is the evidence that
 * the suffix was added rather than spelled.
 */
export const SEPARATED_HANDLE_SUFFIXES: readonly string[] = ['io', 'eng', 'app', 'code'];

/**
 * A leading `the` is stripped only when a separator follows it
 * (`the-real-jsmith`, `the_jsmith`). Without one it is as likely to begin a
 * name — Theodore, Theresa, Theresia, Thessaly, Thenmozhi — and no list of
 * such names is ever complete.
 */
export const LEADING_THE = 'the';

export const HANDLE_MIN_LENGTH = 4;

/**
 * The longest handle whose forms can all be compared with a name. The forms of
 * a handle are together as long as its square, and a pushed record or a file
 * chooses the handle.
 */
export const MAX_HANDLE_FORM_LENGTH = 512;

/** A lower-case letter then a capital: the boundary `handleWords` splits a camelCase handle at. */
const CAMEL_BOUNDARY = /(\p{Ll})(\p{Lu})/gu;

/**
 * The words of a handle, casefolded, in order: the raw handle split at every
 * separator. `normaliseHandle` is their concatenation; `handleStem` also needs
 * to know where the separators were.
 */
function handleWords(raw: string): string[] {
  // Compatibility-fold *before* casefolding: styled letters
  // (`𝐉𝐚𝐧𝐞`) have no case mapping until NFKC turns them into `Jane`, so the
  // other order would keep the capitals and change the result on a second
  // pass. The trailing NFKC recomposes anything the casefold decomposes.
  //
  // A camelCase boundary is a separator too: a lower-case letter followed by
  // a capital is where somebody joined two words, so `TheJSmith` is `the` + `jsmith` and `JSmithCode` is `jsmith` +
  // `code`, exactly as `the-jsmith` and `jsmith-code` are. It is read from the
  // raw handle after the compatibility fold (styled letters have case only
  // then) and before the casefold erases it; `thejsmith`, all lower-case,
  // carries no boundary and stays whole.
  const folded = boundMarkRuns(raw.trim().replace(/^@+/, '')).normalize('NFKC');
  const lowered = folded.replace(CAMEL_BOUNDARY, '$1 $2').toLowerCase().normalize('NFKC');
  // Marks are part of the handle (`अमित`), bar the generic diacritics a
  // casefold leaves loose (`İ` → `i` + U+0307).
  return stripCombiningDiacritics(lowered)
    .split(NON_WORD)
    .filter((w) => w.length > 0);
}

/** Casefolded handle with the leading `@` removed and every non-alphanumeric stripped. */
export function normaliseHandle(raw: string): string {
  return handleWords(raw).join('');
}

/**
 * Run the stemming loop, reporting the forms it passes through to `onForm`:
 * the normalised handle first, then each strip in turn that is short enough
 * to compare. `null` as the result when the handle is nothing but a suffix.
 */
function stemLoop(raw: string, onForm?: (form: string) => void): string | null {
  const words = handleWords(raw);
  if (words.length === 0) return null;
  // Where the words still in the handle begin, and how many characters they
  // have: moving or joining them on every strip would read them all again.
  let start = 0;
  let length = words.reduce((sum, word) => sum + word.length, 0);
  const text = (): string => words.slice(start).join('');
  onForm?.(text());
  const strip = (count: number): void => {
    length -= count;
    if (length <= MAX_HANDLE_FORM_LENGTH) onForm?.(text());
  };
  let changed = true;
  while (changed) {
    changed = false;
    const several = words.length - start > 1;
    const last = words[words.length - 1] as string;
    const noDigits = stripTrailingCharacters(last, '0123456789');
    if (noDigits !== last && (noDigits.length > 0 || several)) {
      if (noDigits.length > 0) words[words.length - 1] = noDigits;
      else words.pop();
      strip(last.length - noDigits.length);
      changed = true;
      continue;
    }
    for (const suffix of HANDLE_SUFFIXES) {
      // A handle that *is* a suffix carries no identity at all.
      if (!several && last === suffix) return null;
      if (last === suffix) {
        words.pop();
      } else if (
        last.length > suffix.length &&
        last.endsWith(suffix) &&
        (!NAME_ENDING_SUFFIXES.includes(suffix) ||
          /\d/u.test(last.charAt(last.length - suffix.length - 1)))
      ) {
        words[words.length - 1] = last.slice(0, -suffix.length);
      } else {
        continue;
      }
      strip(suffix.length);
      changed = true;
      break;
    }
    if (changed) continue;
    if (several && SEPARATED_HANDLE_SUFFIXES.includes(last)) {
      words.pop();
      strip(last.length);
      changed = true;
      continue;
    }
    if (several && words[start] === LEADING_THE) {
      start += 1;
      strip(LEADING_THE.length);
      changed = true;
    }
  }
  return text();
}

/**
 * Stem of a handle, or `null` when the stem is shorter than `minLength` characters.
 * A handle that reduces to a bare suffix (`dev`, `official`, `dev-dev`) is `null`:
 * it carries no identity to block on.
 */
export function handleStem(raw: string, minLength = HANDLE_MIN_LENGTH): string | null {
  const stem = stemLoop(raw);
  return stem !== null && stem.length >= minLength ? stem : null;
}

/**
 * Every form `handleStem` passes through on the way to the stem, the
 * normalised handle first: `theodore42dev` → `theodore42dev`, `theodore42`,
 * `theodore`. Whoever asks "is this handle the name?" has to ask it of each:
 * a strip can land on a string that is no longer the name.
 *
 * After the first, a form over {@link MAX_HANDLE_FORM_LENGTH} is left out, so
 * the forms of a longer handle cannot show that it is *not* the name.
 */
export function handleForms(raw: string): string[] {
  const forms = new Set<string>();
  stemLoop(raw, (form) => forms.add(form));
  return [...forms];
}
