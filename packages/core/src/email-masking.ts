import { asciiDnsSeparators, IDNA_IGNORED_PATTERN, stripIdnaIgnored } from './normalise/domain.js';
import { boundMarkRuns } from './normalise/suffix.js';

/** Preserve the first Unicode code point and the domain, never the mailbox. */
export function maskEmail(value: string): string {
  const at = value.lastIndexOf('@');
  if (at <= 0) return value;
  return `${[...value.replace(/^"/, '')][0]}***${value.slice(at)}`;
}

/** Scan mailbox tokens once, then validate internationalised domains with IDNA. */
export function maskEmailsIn(text: string): string {
  return replaceEmailsIn(text, maskEmail);
}

/** Shared email recogniser for masking and the gateway's batched graph lookup. */
export function replaceEmailsIn(text: string, replace: (email: string) => string): string {
  if (!text.includes('@')) return text;
  return mapEmailUrlComponents(text, (part) => replaceMailboxes(part, replace));
}

/** Preserve HTTP URL delimiters before a transform splits text at existing datum references. */
export function mapEmailUrlComponents(text: string, transform: (part: string) => string): string {
  if (!text.includes('@')) return transform(text);
  const parts: string[] = [];
  let start = 0;
  // U+FEFF counts as JavaScript whitespace but is ignored inside an IDNA host.
  for (const match of text.matchAll(/\bhttps?:\/\/(?:[^\s<>"`]|\ufeff)+/gi)) {
    const url = match[0];
    if (!url.includes('@')) continue;
    parts.push(transform(text.slice(start, match.index)));
    // A slash separates path segments, and the first equals separates a query
    // name from its value. Both characters are legal inside a standalone mailbox.
    const query = url.search(/[?#]/);
    const path = query === -1 ? url : url.slice(0, query);
    parts.push(path.replace(/[^/]+/g, (segment) => transform(segment)));
    if (query !== -1) {
      parts.push(
        url.slice(query).replace(/[^?#&]+/g, (parameter) => {
          const equals = parameter.indexOf('=');
          if (equals === -1) return transform(parameter);
          return `${transform(parameter.slice(0, equals))}=${transform(parameter.slice(equals + 1))}`;
        }),
      );
    }
    start = match.index + url.length;
  }
  return parts.join('') + transform(text.slice(start));
}

// Scan the original spelling so replacements keep its offsets and formatting.
// Some UTS #46 ignored characters are neither marks nor symbols (e.g. soft hyphen).
const DOMAIN_TOKEN = new RegExp(
  String.raw`(?:[\p{L}\p{N}\p{M}\p{Pd}\u00b7\u05f3\u05f4\u0f0b\u30fb.\u3002\uff0e\uff61-]|(?!\p{ASCII})\p{S}|\u200c|\u200d|${IDNA_IGNORED_PATTERN})+`,
  'uy',
);
const RIGHT_TO_LEFT = String.raw`[\p{sc=Hebr}\p{sc=Arab}\p{sc=Syrc}\p{sc=Thaa}\p{sc=Nkoo}]`;
/**
 * Where text that touches an address can start: an emoji, a joiner outside an
 * emoji, or letters that run right to left, which a label cannot mix with Latin
 * ones.
 */
const SUFFIX_START = new RegExp(
  String.raw`\p{Extended_Pictographic}|(?<![\p{Extended_Pictographic}\p{Emoji_Modifier}\ufe0f])[\u200c\u200d]|(?<!${RIGHT_TO_LEFT})${RIGHT_TO_LEFT}`,
  'gu',
);
const IGNORED_RUN = new RegExp(`${IDNA_IGNORED_PATTERN}+`, 'gu');

function replaceMailboxes(text: string, replace: (email: string) => string): string {
  // Bound quoted mailbox scanning so unmatched quotes cannot rescan an unbounded suffix.
  const local =
    /"(?:[^"\\\r\n]|\\.){1,64}"(?=@)|(?:[\p{L}\p{N}\p{M}.!#$%&'*+/=?^_`{|}~-]|(?!\p{ASCII})\p{S}|\u200c|\u200d)+/gu;
  const parts: string[] = [];
  let copied = 0;
  for (let token = local.exec(text); token !== null; token = local.exec(text)) {
    const at = local.lastIndex;
    if (text[at] !== '@') continue;
    // Quotes can also enclose prose that holds an address. If no domain follows
    // them, read what is inside. The 64-character bound keeps this linear.
    if (token[0].startsWith('"')) local.lastIndex = token.index + 1;
    DOMAIN_TOKEN.lastIndex = at + 1;
    // Consecutive separators cannot be part of a domain. Prose can follow
    // the address immediately, as in "person@example.org...thanks".
    const sourceDomain = DOMAIN_TOKEN.exec(text)?.[0] ?? '';
    const domainText = stripIdnaIgnored(sourceDomain);
    const firstDomain = asciiDnsSeparators(domainText).split('..', 1)[0] ?? '';
    // Prose dashes and periods may touch the address. A DNS label cannot end
    // in an ASCII hyphen, but one inside the label is part of the address.
    let length = firstDomain.length;
    while (length > 0 && /[.-]/u.test(firstDomain.charAt(length - 1))) length--;
    let candidate = firstDomain.slice(0, length);
    if (!candidate) continue;
    if (!isEmailDomain(candidate)) {
      // Text can follow the address with no space. Keep the longest valid host
      // before it, including hosts that themselves contain emoji.
      // Bound fallback probes to DNS's 253 characters, two UTF-16 units each.
      const suffixes = [...candidate.slice(0, 2 * 253 + 2).matchAll(SUFFIX_START)];
      const host = suffixes
        .reverse()
        .map((m) => candidate.slice(0, m.index).replace(/[.-]{1,508}$/, ''))
        .find(isEmailDomain);
      if (host === undefined) continue;
      candidate = host;
    }
    // Restore the end offset in the original text, including format characters
    // in the mailbox, before passing its unmodified spelling to the caller.
    let domainEnd = candidate.length;
    if (domainText !== sourceDomain) {
      for (const run of sourceDomain.matchAll(IGNORED_RUN)) {
        if (run.index > domainEnd) break;
        domainEnd += run[0].length;
      }
    }
    const end = at + 1 + domainEnd;
    parts.push(text.slice(copied, token.index), replace(text.slice(token.index, end)));
    copied = end;
    local.lastIndex = end;
  }
  return parts.length ? parts.join('') + text.slice(copied) : text;
}

function isEmailDomain(domain: string): boolean {
  const labels = domainToAscii(domain).split('.');
  return (
    labels.length >= 2 && labels.every((label) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label))
  );
}

/** Mask a JSON read projection, including arbitrary source property names. */
export function maskEmailValues<T>(value: T): T {
  if (typeof value === 'string') return maskEmailsIn(value) as T;
  if (Array.isArray(value)) return value.map(maskEmailValues) as T;
  if (value !== null && typeof value === 'object' && !(value instanceof Date)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [maskEmailsIn(key), maskEmailValues(item)]),
    ) as T;
  }
  return value;
}

/** Conservative telephone recognition: require an international prefix or grouped local number. */
export function maskPhonesIn(text: string): string {
  return replacePhonesIn(text, () => '[phone withheld]');
}
export function replacePhonesIn(text: string, replace: (phone: string) => string): string {
  return text.replace(
    /(?<![\p{L}\p{N}_-])(?:\+[1-9]\d{9,14}|\+\d{1,3}[ .-](?:\(?\d{2,4}\)?[ .-]){1,3}\d{3,6}|\(\d{3}\)[ .-]?\d{3}[ .-]\d{4}|\d{3}[ -]\d{3}[ -]\d{4})(?![\p{L}\p{N}_-])/gu,
    (value) => (value.replace(/\D/g, '').length >= 10 ? replace(value) : value),
  );
}

/**
 * IDNA to ASCII through the WHATWG URL parser, which is a language global
 * rather than a Node import, so core stays free of I/O (test/invariants).
 * The parser also refuses hosts it would read as IPv4 (`host.123`), which a
 * mailbox can still carry: an ASCII candidate it refuses is lowercased and left
 * to the label check, so it is masked rather than passed through. A non-ASCII
 * one it refuses is not a domain at all and becomes ''.
 */
function domainToAscii(domain: string): string {
  try {
    return new URL(`http://${boundMarkRuns(domain)}`).hostname;
  } catch {
    return /^[\x21-\x7e]+$/.test(domain) ? domain.toLowerCase() : '';
  }
}
