/**
 * What leaves the instance, and what does not (ADR 0035, ADR 0007).
 *
 * This is the one file that turns two identities into the state a judgment
 * provider is sent, and it is deliberately the only one: the privacy
 * rule — never an email address, a phone number, message text or an avatar —
 * is a rule about a mapping, and a rule about a mapping is checkable in the
 * place the mapping lives. `PairAccount` is a `z.strictObject`, so a field
 * added here without being added there is refused rather than sent.
 *
 * What goes: source, handle, display name, bio, title, company, location,
 * non-self URLs, the **domain** of an address, first and last seen, an activity
 * summary by kind, and the matcher's signals as agree/disagree/variant.
 *
 * What does not, and why:
 * - **addresses and phone numbers** — the deterministic tier is what an address
 *   is for, and a local part is somebody's name again, in a request body that
 *   leaves the building. The rule is enforced on the *shape* of every URL and
 *   cross-reference as well as on the `email` field, because an `sso-v2:` subject
 *   and a catalogue mapping's column are both places an address arrives under
 *   another name;
 * - **message text** — never stored, so there is none to send (ADR 0007);
 * - **avatars** — the model reads text, and a URL to a face is a face;
 * - **the matcher's `p`** — a model told what the matcher already thinks cannot
 *   be measured against it, which is the whole of Phase A.
 */
import { domainToASCII } from 'node:url';
import type { Identity, Observation, ScoreBreakdown } from '@ocmgr/core';
import { compareInstants, emailDomain, textPrefix } from '@ocmgr/core';
import {
  type PairAccount,
  type PairSubject,
  PairSubject as PairSubjectSchema,
} from '@ocmgr/judgment';

/** Fields whose value may be read into the state, in the order they are read. */
const TEXT_FIELDS = {
  handle: 'handle',
  display_name: 'name',
  bio: 'bio',
  title: 'title',
  company: 'company',
} as const;

const latest = (observations: readonly Observation[], field: string): string | undefined => {
  let best: Observation | undefined;
  for (const o of observations) {
    if (o.field !== field) continue;
    if (best === undefined || compareInstants(o.observedAt, best.observedAt) > 0) best = o;
  }
  const value = best?.value.trim();
  // Bios and display names can carry contact details just as URLs can. Check
  // the original value before truncating, so a cut-off address cannot slip out.
  if (value === undefined || value === '' || carriesContactDetails(value)) return undefined;
  const projected = textPrefix(value, 500);
  // Truncation can turn a long non-contact digit run into a phone-shaped one.
  return carriesContactDetails(projected) ? undefined : projected;
};

const CONTACT_REMOVED = '[contact removed]';

/**
 * The same recognisers, used to take a contact detail *out* of running text
 * rather than to drop the field that holds it. Thread tone (ADR 0038) sends a
 * message body to the provider because the words are the evidence; an address
 * or a phone number somebody typed into that message is not, and ADR 0035's
 * rule that neither reaches the provider applies to it as much as to a bio.
 * Whatever this cannot rewrite in place (a percent-encoded address, say) is
 * still caught by {@link carriesContactDetails}, and the caller declines to
 * ask at all.
 */
export function stripContactDetails(value: string): string {
  const phone = (match: string): string => {
    const end = phoneEnd(match);
    return end === undefined ? match : CONTACT_REMOVED + match.slice(end);
  };
  return stripMailboxes(value)
    .replace(PHONE_LABEL, (match: string, number: string) => match.replace(number, phone(number)))
    .replace(PHONE_SHAPED, phone);
}

/**
 * An address hiding inside something that is not called an address.
 *
 * Two of the three `xref` producers build `sso-v2:<provider>[@<scope>]:<uid>` out
 * of whatever a third party's identity provider chose as a subject, and for
 * Google and for plenty of Discourse Connect installs that subject **is** an
 * email address — the sibling parser next to them says so in as many words
 * (`packages/connectors/discourse/src/parse.ts`, `associatedAccountFragments`).
 * A catalogue mapping can put any column at all into `url` or `xref`, and a
 * marketing link can carry `?email=…`. None of those is called an address by
 * anything, and all of them would leave the instance as one.
 *
 * So the rule is applied to the *shape* rather than to the field name, which is
 * the only way it can hold for a mapping nobody has written yet: a value with
 * an address anywhere in it, encoded or not, is dropped rather than trimmed —
 * a URL with somebody's address cut out of it is a different URL, and the model
 * is not owed it. The same rule covers free-text profile fields and clearly
 * formatted phone contacts (ADR 0035); dates and ordinary counts remain useful.
 */
// This recognises private contact shapes, not deliverability. Track local
// starts while walking forward: an unanchored `local+@domain` regexp retries
// every suffix of an unrestricted profile string with no @ (quadratic work).
// Domain walks stop before the next @, so each character is examined at most
// once by that walk and once by the outer scan. Quoted locals are tracked in
// the same pass, including escaped quotes, without rescanning quote suffixes.
const LOCAL_CHARACTER = /[\w.!#$%&'*+/=?^`{|}~-]/;
// Invisible format characters (soft hyphen, zero-width space and joiners, word
// joiner, BOM) render nothing, so one inside a domain must not end its label.
const DOMAIN_CHARACTER = /[\p{L}\p{N}\p{M}_\-\u00AD\u200B-\u200D\u2060\uFEFF]/u;
// Fullwidth and small commercial ats are what CJK input methods type beside
// the ideographic and fullwidth dots the domain walk already accepts.
const AT_SIGN = /[@\uFE6B\uFF20]/;
const DOMAIN_SEPARATOR = /[.\u3002\uFF0E\uFF61]/;
const LITERAL_CHARACTER = /[a-z\d:.%-]/i;

interface MailboxSpan {
  start: number;
  end: number;
}

function domainEnd(value: string, start: number): number | undefined {
  if (value[start] === '[') {
    let end = start + 1;
    while (end < value.length && LITERAL_CHARACTER.test(value[end] ?? '')) end++;
    return end > start + 1 && value[end] === ']' ? end + 1 : undefined;
  }
  let end = start;
  let labels = 0;
  let lastLabelEnd = start;
  while (end < value.length) {
    const labelStart = end;
    while (end < value.length) {
      const character = String.fromCodePoint(value.codePointAt(end) ?? 0);
      if (!DOMAIN_CHARACTER.test(character)) break;
      end += character.length;
    }
    if (end === labelStart) break;
    labels++;
    lastLabelEnd = end;
    if (!DOMAIN_SEPARATOR.test(value[end] ?? '')) break;
    end++;
  }
  return labels >= 2 ? lastLabelEnd : undefined;
}

function* mailboxSpans(value: string): Generator<MailboxSpan> {
  let localStart = 0;
  let quoteStart = -1;
  let closedQuoteStart = -1;
  let closedQuoteEnd = -1;
  let escaped = false;
  for (let i = 0; i < value.length; i++) {
    const character = value[i] ?? '';
    if (AT_SIGN.test(character)) {
      const start = closedQuoteEnd === i ? closedQuoteStart : localStart;
      if (start >= 0 && start < i) {
        const end = domainEnd(value, i + 1);
        if (end !== undefined) yield { start, end };
      }
    }
    if (character === '\r' || character === '\n') {
      quoteStart = -1;
      escaped = false;
    } else if (escaped) {
      escaped = false;
    } else if (character === '"') {
      closedQuoteStart = quoteStart;
      closedQuoteEnd = i + 1;
      quoteStart = i;
    } else if (character === '\\' && quoteStart >= 0) {
      escaped = true;
    }
    // SMTPUTF8 locals include non-ASCII characters, including combining marks
    // and supplementary code points; keep their entire UTF-16 span together.
    if (value.charCodeAt(i) < 0x80 && !LOCAL_CHARACTER.test(character)) localStart = i + 1;
  }
}

function stripMailboxes(value: string): string {
  const spans: MailboxSpan[] = [];
  for (const span of mailboxSpans(value)) {
    // A quoted local can contain one or more ordinary mailbox shapes. Merge
    // those inner spans into the complete quoted mailbox when its @ is seen.
    while (spans.length > 0) {
      const previous = spans[spans.length - 1];
      if (previous === undefined || previous.end < span.start) break;
      span.start = Math.min(previous.start, span.start);
      spans.pop();
    }
    spans.push(span);
  }
  const parts: string[] = [];
  let cursor = 0;
  for (const { start, end } of spans) {
    parts.push(value.slice(cursor, start), CONTACT_REMOVED);
    cursor = end;
  }
  parts.push(value.slice(cursor));
  return parts.join('');
}

// Recognisable contact formats, not arbitrary digits: years, dates, counts and
// source-account IDs are useful evidence. International numbers have a +;
// national numbers need grouping or an explicit telephone label.
// Match original spans: normalising the whole string would change unrelated
// prose and supplementary digits would make offsets refer to a different string.
// Zs includes nonbreaking/narrow spaces used to keep printed numbers together.
// Newlines are not phone separators here; callers screen again after any
// whitespace folding or truncation that can create a new contact shape.
const PHONE_SHAPED =
  /[+＋]\p{Nd}[\p{Nd}\p{Zs}\t().（）．\-\u2010-\u2015\u2212\uFF0D]*\p{Nd}|[(（]\p{Nd}{2,4}[)）][\p{Nd}\p{Zs}\t().（）．\-\u2010-\u2015\u2212\uFF0D]*\p{Nd}|(?<![\p{L}\p{N}_])\p{Nd}{2,4}[\p{Zs}\t.．\-\u2010-\u2015\u2212\uFF0D]\p{Nd}{3,4}[\p{Zs}\t.．\-\u2010-\u2015\u2212\uFF0D]\p{Nd}{3,4}(?![\p{L}\p{N}_])/gu;
const PHONE_LABEL =
  /\b(?:tel(?:ephone)?|phone|mobile|call)\s*(?:[:=：＝]\s*)?([+＋]?\p{Nd}[\p{Nd}\p{Zs}\t().（）．\-\u2010-\u2015\u2212\uFF0D]*\p{Nd})/giu;
const PHONE_DIGIT = /\p{Nd}/u;
/**
 * Where the phone number in a phone-shaped run ends, or `undefined` if it has
 * none. The separators are greedy, so a number followed by more numbers
 * (`+44 7700 900123 2015 - 2024`) is one run with too many digits for E.164;
 * the number is its longest leading run of whole digit groups that fits.
 */
function phoneEnd(value: string): number | undefined {
  let digits = 0;
  let end: number | undefined;
  let offset = 0;
  for (const character of value) {
    offset += character.length;
    if (!PHONE_DIGIT.test(character)) continue;
    if (++digits > 15) break;
    const next = String.fromCodePoint(value.codePointAt(offset) ?? 0);
    if (digits >= 7 && (offset >= value.length || !PHONE_DIGIT.test(next))) end = offset;
  }
  return end;
}
const isPhoneContact = (value: string): boolean => phoneEnd(value) !== undefined;

export function carriesContactDetails(value: string): boolean {
  const contains = (text: string): boolean => {
    if (mailboxSpans(text).next().done === false) return true;
    for (const match of text.matchAll(PHONE_SHAPED)) {
      if (isPhoneContact(match[0])) return true;
    }
    for (const match of text.matchAll(PHONE_LABEL)) {
      if (isPhoneContact(match[1] ?? '')) return true;
    }
    return false;
  };
  // Compatibility forms (fullwidth letters and signs, presentation forms) are
  // screened as what they display as; this can only add matches.
  if (contains(value)) return true;
  const normalized = value.normalize('NFKC');
  if (normalized !== value && contains(normalized)) return true;
  // Unrestricted observations can be megabytes long. Screen each distinct
  // representation once, without dropping anything beyond the output budget.
  if (!value.includes('%')) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    // A literal percent in a bio must not hide the encoded contact beside it.
    decoded = value.replace(/(?:%[\da-f]{2})+/gi, (encoded) => {
      try {
        return decodeURIComponent(encoded);
      } catch {
        return encoded;
      }
    });
  }
  if (decoded === value || decoded === normalized) return false;
  if (contains(decoded)) return true;
  const decodedNormalized = decoded.normalize('NFKC');
  return (
    decodedNormalized !== decoded &&
    decodedNormalized !== value &&
    decodedNormalized !== normalized &&
    contains(decodedNormalized)
  );
}

const all = (observations: readonly Observation[], fields: readonly string[]): string[] => {
  const out: string[] = [];
  for (const o of observations) {
    if (!fields.includes(o.field)) continue;
    const raw = o.value.trim();
    if (raw === '' || carriesContactDetails(raw)) continue;
    const value = textPrefix(raw, 500);
    if (carriesContactDetails(value)) continue;
    if (!out.includes(value)) out.push(value);
  }
  return out;
};

export interface AccountStateOptions {
  /** `{ 'slack.message': 42 }`. Counts only; a ref or a title is not a count. */
  activity?: Record<string, number> | undefined;
}

/** Matching normalisation is deliberately permissive; provider state is not. */
function providerEmailDomain(value: string): string | undefined {
  const candidate = emailDomain(value);
  // Reject URL syntax, escapes and arbitrary text before IDNA conversion can
  // interpret them. A domain-shaped field is still subject to the contact rule.
  if (
    !candidate ||
    candidate.length > 253 ||
    !/^[\p{L}\p{N}\p{M}.\-\u3002\uFF0E\uFF61]+$/u.test(candidate) ||
    carriesContactDetails(candidate)
  )
    return undefined;
  const domain = domainToASCII(candidate).toLowerCase();
  const labels = domain.split('.');
  if (
    domain.length > 253 ||
    labels.length < 2 ||
    labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
    carriesContactDetails(domain)
  )
    return undefined;
  return domain;
}

export function accountState(identity: Identity, options: AccountStateOptions = {}): PairAccount {
  const observations = identity.observations ?? [];
  const city = latest(observations, 'location_city');
  const country = latest(observations, 'location_country');
  // Each part is at most 500 characters and so is the contract's `location`:
  // joined unsliced, a long city and country would fail `PairAccount` and
  // cause the whole pair to be skipped.
  const location = textPrefix([city, country].filter((v) => v !== undefined).join(', '), 500);
  /*
   * The domain, preferring `valueNorm`, the address the matcher keys on.
   * Its permissive domain split
   * is validated here as a DNS name and checked for contact details before it
   * can leave the instance. The local part never appears in this object.
   */
  let domain: string | undefined;
  for (const o of observations) {
    if (o.field !== 'email' && o.field !== 'commit_email') continue;
    // `||`, not `??`: `loadIdentities` writes an absent `valueNorm` as '',
    // which is not nullish and would hide the original value.
    const candidate = providerEmailDomain(o.valueNorm || o.value);
    if (candidate !== undefined) {
      domain = candidate;
      break;
    }
  }
  const urls = all(observations, ['url', 'xref']).slice(0, 10);
  // A generic push or CSV mapping chooses its own activity type. A count is
  // safe, but its source-provided key may itself name a contact.
  const summary = Object.fromEntries(
    Object.entries(options.activity ?? {}).filter(([type]) => !carriesContactDetails(type)),
  );
  return PairSubjectSchema.shape.a.parse({
    source: identity.sourceKind,
    ...Object.fromEntries(
      Object.entries(TEXT_FIELDS)
        .map(([key, field]) => [key, latest(observations, field)])
        .filter(([, value]) => value !== undefined),
    ),
    ...(location === '' || carriesContactDetails(location) ? {} : { location }),
    ...(urls.length === 0 ? {} : { urls }),
    ...(domain === undefined ? {} : { email_domain: domain }),
    ...(identity.firstSeen === undefined ? {} : { first_seen: identity.firstSeen }),
    ...(identity.lastSeen === undefined ? {} : { last_seen: identity.lastSeen }),
    ...(Object.keys(summary).length === 0 ? {} : { activity_summary: summary }),
  });
}

/** Signals that can cross the judgment boundary; no score or matcher decision. */
export interface JudgmentEvidence {
  signals: readonly {
    signal: string;
    outcome: ScoreBreakdown['signals'][number]['outcome'];
    variant?: string | undefined;
  }[];
}

/** The matcher's evidence, without its conclusion: no weights, no `p`, no gate. */
export function stateBreakdown(breakdown: JudgmentEvidence): PairSubject['breakdown'] {
  return breakdown.signals
    .filter((s) => s.outcome !== 'missing')
    .slice(0, 40)
    .map((s) => ({
      signal: s.signal,
      outcome: s.outcome as 'agree' | 'disagree',
      ...(s.variant === undefined ? {} : { variant: textPrefix(s.variant, 64) }),
    }));
}

export function pairSubject(
  a: Identity,
  b: Identity,
  breakdown: JudgmentEvidence,
  activity?: Map<string, Record<string, number>>,
): PairSubject {
  return PairSubjectSchema.parse({
    a: accountState(a, { activity: activity?.get(a.id) }),
    b: accountState(b, { activity: activity?.get(b.id) }),
    breakdown: stateBreakdown(breakdown),
  });
}
