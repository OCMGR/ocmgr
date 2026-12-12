import { compareStrings } from './compare.js';
import { maskEmailsIn, maskPhonesIn } from './email-masking.js';

/** Closed vocabulary; dynamic suffixes are bounded source names or custom field keys. */
export const REFERENCE_FIELDS = [
  'email',
  'email_sha256',
  'email_md5',
  'name',
  'first_name',
  'last_name',
  'handle.<source>',
  'external_id.<source>',
  'company',
  'title',
  'custom.<key>',
] as const;
export const MEMBER_REFERENCE_RE =
  /^\{\{datum:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\.(email|email_sha256|email_md5|name|first_name|last_name|company|title|(?:handle|external_id)\.[a-z][a-z0-9_-]{0,63}|custom\.[a-zA-Z0-9_-]{1,128}))?\}\}$(?![\s\S])/i;
/** Ephemerals carry 192 random bits; phone is policy-only, never a member field. */
export const EPHEMERAL_REFERENCE_KINDS = ['email', 'phone'] as const;
export const EPHEMERAL_REFERENCE_RE = /^\{\{datum:x_([A-Za-z0-9_-]{22,64})\}\}$(?![\s\S])/;
export interface ReferenceOccurrence {
  memberId?: string;
  token?: string;
  field: string;
  start: number;
  end: number;
}
/** Every prefix must parse, including after a valid token. Offsets are UTF-16, end exclusive. */
export function referenceOccurrences(text: string): ReferenceOccurrence[] {
  const result: ReferenceOccurrence[] = [];
  const prefix = /\{\{datum:/gi;
  for (let match = prefix.exec(text); match; match = prefix.exec(text)) {
    const start = match.index;
    const close = text.indexOf('}}', prefix.lastIndex);
    if (close < 0) throw new Error('Malformed reference');
    const end = close + 2;
    const raw = text.slice(start, end);
    const member = MEMBER_REFERENCE_RE.exec(raw);
    const ephemeral = EPHEMERAL_REFERENCE_RE.exec(raw);
    if (ephemeral?.[1]) result.push({ token: ephemeral[1], field: 'ephemeral', start, end });
    else if (
      member?.[1] &&
      member[2] &&
      (member[2].startsWith('custom.') || member[2] === member[2].toLowerCase())
    )
      result.push({ memberId: member[1].toLowerCase(), field: member[2], start, end });
    else throw new Error('Malformed or bare reference');
    prefix.lastIndex = end;
  }
  return result;
}
export const memberRef = (id: string) => `{{datum:${id}}}`;
export const memberLabel = (id: string) => `Member ${id.replace(/-/g, '').slice(0, 4)}`;
/** What replaces a lone first or last name: it names nobody, so it cannot misattribute. */
export const NAME_WITHHELD = '[name withheld]';
export interface AgentMember {
  id: string;
  /**
   * Whole identity values the graph holds for the member: names, handles (as
   * observed and normalised), per-account display names, external ids,
   * addresses and profile URLs. Each becomes the member's reference.
   */
  values: string[];
  /** Single name tokens (a first name, a surname). Replaced in free text only, by {@link NAME_WITHHELD}. */
  nameTokens?: string[];
  resolvable: string[];
  identityIds: string[];
  accounts?: { connectionId: string; externalId: string }[];
}

/**
 * Words a handle can share with the vocabulary every output is full of: source
 * kinds, activity kinds, enum values, the community's own labels and plain
 * English. A handle that is one of these is never replaced outside free text,
 * because replacing it would rewrite `source: "github"` or a tag called
 * `champion` and announce which word the handle is. Free text still replaces
 * it: a title is prose, where the handle is the likelier reading.
 */
const COMMON_WORDS = new Set(
  `
about access account accounts action active activity admin admins agent agents all and answer
answered answers any api app apps archive archived bettermode bevy bigquery blog board bot bots
bug build calendar calendly call card cards category champion champions channel channels chat
circle code comment comments commonroom community company config connection contact contacts
content contributor contributors core create created csv custom daily data default design dev
developer developers digest discord discourse docs done draft email emails enabled engineer
enrichment error event events export false feature feedback fields file filter first flarum
forum general generic github gitlab google gradual group guest guests help home hubspot idea
ideas info intro issue issues join joined last lead leads link links list live luma main
manager marketing master meetup member members merged message messages mixpanel moderator
moderators monthly name news none note notes null official open opened organisation other
owner owners page people person piece pieces post posted posts postgres posthog product
project public pull question questions random reddit release releases reply report reports
repository review salesforce sales segment segments snowflake source speaker speakers staff
standard stackoverflow status store support survey tag tags team test thread threads ticket
title topic topics true typeform unknown update user users vanilla verint video volunteer
webhook weekly welcome youtube zoom
`
    .split(/\s+/)
    .filter(Boolean),
);

/**
 * Whether a whole identity value is personal enough to replace anywhere in a
 * result, not only inside annotated free text:
 *
 * - an address (anything with an `@`), or a URL;
 * - a name of two or more words;
 * - a single word of at least four characters that is not purely numeric and
 *   not in {@link COMMON_WORDS}.
 *
 * A purely numeric value (a Discourse user id, a year) is never replaced
 * anywhere: it is indistinguishable from a count, a date part or a timestamp.
 */
export function clearlyPersonal(value: string): boolean {
  const v = value.trim();
  if (/^[\d\s.,:+-]*$/.test(v)) return false;
  if (v.includes('@') || (v.includes('/') && v.includes('.'))) return true;
  if (v.split(/\s+/).length >= 2) return v.length >= 5;
  return v.length >= 4 && !COMMON_WORDS.has(v.toLowerCase());
}

export interface ScrubOptions {
  /** Mask telephone numbers too. */
  phones?: boolean;
  /**
   * `text` (the default) is annotated free text: every identity value of four
   * or more characters becomes a reference, and lone name tokens of three or
   * more become {@link NAME_WITHHELD}. `output` is the conservative pass over
   * everything else, which replaces only {@link clearlyPersonal} values.
   */
  scope?: 'text' | 'output';
}

/** Longest first, one pass: inserted references are never scanned as personal values. */
export function agentTextScrubber(
  members: readonly AgentMember[],
  options: ScrubOptions | boolean = {},
): (text: string) => string {
  const { phones = false, scope = 'text' } =
    typeof options === 'boolean' ? { phones: options } : options;
  const replacements = new Map<string, string>();
  // Lower-casing can change a value's length (`İ` becomes `i` + U+0307), and a
  // case-insensitive pattern built from the lowered key then no longer matches
  // the spelling it came from. Keep every spelling seen; replacement still looks
  // up the lowered match.
  const spellings = new Set<string>();
  const numeric = (value: string) => /^[\d\s.,:+-]*$/.test(value);
  for (const member of members)
    for (const raw of member.values) {
      const value = raw.trim();
      if (numeric(value) || MEMBER_REFERENCE_RE.test(value)) continue;
      if (scope === 'output' ? !clearlyPersonal(value) : value.length < 4 && !value.includes('@'))
        continue;
      const key = value.toLowerCase();
      spellings.add(value);
      const reference = memberRef(member.id);
      const previous = replacements.get(key);
      replacements.set(key, previous && previous !== reference ? '[value withheld]' : reference);
    }
  if (scope === 'text')
    for (const member of members)
      for (const raw of member.nameTokens ?? []) {
        const token = raw.trim().toLowerCase();
        if (token.length >= 3 && !numeric(token)) {
          if (!replacements.has(token)) replacements.set(token, NAME_WITHHELD);
          spellings.add(raw.trim());
        }
      }
  const words = [...new Set([...replacements.keys(), ...spellings])].sort(
    (a, b) => b.length - a.length || compareStrings(a, b),
  );
  const pattern = words.length
    ? new RegExp(
        `(?<![\\p{L}\\p{N}_])(?:${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![\\p{L}\\p{N}_])`,
        'giu',
      )
    : undefined;
  return (text) => {
    // Protect references before replacement, including repeat projection in explore.
    const pieces = text.split(/(\{\{datum:[^{}]+\}\}|\[(?:name|value) withheld\])/gi);
    return pieces
      .map((part, index) => {
        if (
          index % 2 &&
          (part.startsWith('[') ||
            MEMBER_REFERENCE_RE.test(part) ||
            EPHEMERAL_REFERENCE_RE.test(part))
        )
          return part;
        const scrubbed = maskEmailsIn(
          pattern ? part.replace(pattern, (v) => replacements.get(v.toLowerCase()) ?? v) : part,
        );
        return phones ? maskPhonesIn(scrubbed) : scrubbed;
      })
      .join('');
  };
}
