/**
 * Company-domain derivation. Freemail and ISP domains never identify an employer,
 * so they are excluded from the `domain_name` blocking key and the domain signal.
 */

import { boundMarkRuns } from './suffix.js';
import { NON_WORD, stripCombiningDiacritics } from './transliterate.js';

export const FREEMAIL_DOMAINS: ReadonlySet<string> = new Set([
  // Google
  'gmail.com',
  'googlemail.com',
  // Microsoft
  'hotmail.com',
  'hotmail.co.uk',
  'hotmail.fr',
  'hotmail.de',
  'hotmail.it',
  'hotmail.es',
  'outlook.com',
  'outlook.co.uk',
  'live.com',
  'live.co.uk',
  'live.fr',
  'live.de',
  'msn.com',
  // Yahoo / AOL
  'yahoo.com',
  'yahoo.co.uk',
  'yahoo.fr',
  'yahoo.de',
  'yahoo.co.jp',
  'yahoo.com.br',
  'yahoo.ca',
  'yahoo.com.au',
  'ymail.com',
  'rocketmail.com',
  'aol.com',
  'aim.com',
  // Apple
  'icloud.com',
  'me.com',
  'mac.com',
  // Privacy-first providers
  'protonmail.com',
  'protonmail.ch',
  'proton.me',
  'pm.me',
  'tutanota.com',
  'tutamail.com',
  'tuta.io',
  'tuta.com',
  'fastmail.com',
  'fastmail.fm',
  'hey.com',
  'duck.com',
  'posteo.de',
  'posteo.net',
  'mailbox.org',
  'zoho.com',
  'zohomail.com',
  // Russia / CIS
  'yandex.com',
  'yandex.ru',
  'ya.ru',
  'mail.ru',
  'bk.ru',
  'inbox.ru',
  'list.ru',
  'rambler.ru',
  // Germany / Austria / Switzerland
  'gmx.com',
  'gmx.de',
  'gmx.net',
  'gmx.at',
  'gmx.ch',
  'web.de',
  't-online.de',
  'freenet.de',
  'bluewin.ch',
  // France
  'orange.fr',
  'wanadoo.fr',
  'free.fr',
  'laposte.net',
  'sfr.fr',
  'bbox.fr',
  // Italy / Spain / Netherlands
  'libero.it',
  'virgilio.it',
  'tiscali.it',
  'alice.it',
  'terra.es',
  'ziggo.nl',
  'kpnmail.nl',
  // UK ISPs
  'btinternet.com',
  'btopenworld.com',
  'sky.com',
  'talktalk.net',
  'virginmedia.com',
  'ntlworld.com',
  'blueyonder.co.uk',
  'plus.net',
  // North American ISPs
  'comcast.net',
  'verizon.net',
  'att.net',
  'sbcglobal.net',
  'cox.net',
  'charter.net',
  'earthlink.net',
  'bellsouth.net',
  'optonline.net',
  'shaw.ca',
  'rogers.com',
  'sympatico.ca',
  'telus.net',
  // Australia / NZ
  'bigpond.com',
  'bigpond.net.au',
  'optusnet.com.au',
  'iinet.net.au',
  'xtra.co.nz',
  // Asia
  'qq.com',
  '163.com',
  '126.com',
  'sina.com',
  'foxmail.com',
  'naver.com',
  'daum.net',
  'hanmail.net',
  'rediffmail.com',
  // Disposable / relay
  'mailinator.com',
  'guerrillamail.com',
  'privaterelay.appleid.com',
  'users.noreply.github.com',
]);

// UTS #46, Unicode 17.0 (tr46 6.0.0 mappingTable.json, status "ignored").
// Literal code points and ranges let the database use the same class under C collation.
export const IDNA_IGNORED_PATTERN =
  '[\u00ad\u034f\u115f-\u1160\u17b4-\u17b5\u180b-\u180f\u200b\u2060-\u2064\u206a-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\u{1bca0}-\u{1bca3}\u{1d173}-\u{1d17a}\u{e0100}-\u{e01ef}]';
const idnaIgnored = new RegExp(IDNA_IGNORED_PATTERN, 'gu');
export function stripIdnaIgnored(domain: string): string {
  return domain.replace(idnaIgnored, '');
}

/** IDNA's three alternative label separators, for parsing DNS names without changing stored keys. */
export function asciiDnsSeparators(domain: string): string {
  return domain.replace(/[。．｡]/gu, '.');
}

/** True when the domain is a freemail, ISP or relay domain that says nothing about an employer. */
export function isFreemailDomain(domain: string): boolean {
  // Fold compatibility spellings only for this exclusion; a corporate domain
  // keeps its source spelling as an organisation and matcher key.
  const host = stripIdnaIgnored(domain.trim()).normalize('NFKC').replaceAll('。', '.');
  return FREEMAIL_DOMAINS.has(host.toLowerCase().replace(/\.$/, ''));
}

/** Domain part of an email, lowercased; `null` when the input is not `local@domain`. */
export function emailDomain(email: string): string | null {
  const at = email.lastIndexOf('@');
  if (at <= 0 || at === email.length - 1) return null;
  const domain = email
    .slice(at + 1)
    .trim()
    .toLowerCase();
  return asciiDnsSeparators(domain).includes('.') && !domain.includes(' ') ? domain : null;
}

/**
 * The employer-ish domain of an email, or `null` when the domain is freemail/ISP
 * or the input is not an email. No public-suffix logic: `mail.acme.com` stays as is.
 */
export function companyDomainFromEmail(email: string): string | null {
  const domain = emailDomain(email);
  if (domain === null) return null;
  return isFreemailDomain(domain) ? null : domain;
}

/** A corporate email's host as it appears in a URL key. Mailbox and organisation keys keep the source spelling. */
export function companySiteHost(email: string): string | null {
  const domain = companyDomainFromEmail(email);
  if (domain === null) return null;
  if (/^[a-z0-9.-]+$/.test(domain)) return domain.replace(/\.$/, '');
  // A malformed source value must never contribute credentials, a port or a path to a URL.
  if (/[\\/@:%?#\s]/u.test(domain)) return null;
  try {
    return new URL(`https://${domain}`).hostname.replace(/\.$/, '');
  } catch {
    return null;
  }
}

/** Corporate email host and its parents for comparison with URL keys, stopping before a bare TLD. */
export function companyDomainParents(email: string): string[] {
  const domains: string[] = [];
  let domain = companySiteHost(email);
  while (domain?.includes('.')) {
    domains.push(domain);
    domain = domain.slice(domain.indexOf('.') + 1);
  }
  return domains;
}

/**
 * Legal-form suffixes and decorations an employer's name is written with in one
 * place and without in another: "Acme, Inc." on a CSV row, "Acme" on a GitHub
 * profile, "@acme" in a Slack field.
 */
const COMPANY_SUFFIXES: ReadonlySet<string> = new Set([
  'inc',
  'incorporated',
  'llc',
  'llp',
  'ltd',
  'limited',
  'plc',
  'corp',
  'corporation',
  'co',
  'company',
  'gmbh',
  'ag',
  'sa',
  'sas',
  'srl',
  'spa',
  'bv',
  'nv',
  'ab',
  'as',
  'oy',
  'pty',
  'pte',
  'kk',
  'group',
  'holdings',
  'technologies',
  'technology',
  'labs',
  'software',
  'systems',
]);

/**
 * What people write in the employer field when they do not have an employer.
 *
 * GitHub's `company` is free text and a large share of it is one of these, so
 * without the list the `company` signal reads "two people both wrote
 * freelance" as an agreeing employer worth +2.0. It is the same mistake
 * `FREEMAIL_DOMAINS` exists to stop one field over: a value shared by
 * thousands of unrelated people is not evidence about any of them.
 *
 * Only the whole normalised value is matched, never a token inside one, so
 * "Student Beans" and "Remote Protocol Labs" are still employers.
 */
const NON_EMPLOYERS: ReadonlySet<string> = new Set([
  'freelance',
  'freelancer',
  'freelancing',
  'self employed',
  'selfemployed',
  'self',
  'independent',
  'independent contractor',
  'contractor',
  'consultant',
  'unemployed',
  'student',
  'retired',
  'none',
  'n a',
  'na',
  'nil',
  'nowhere',
  'unknown',
  'home',
  'remote',
  'earth',
  'world',
  'internet',
  'open source',
  'oss',
  'various',
  'myself',
  'me',
  'personal',
  'private',
  'individual',
  'looking for work',
  'open to work',
  'ex',
]);

/**
 * Matching key for a stated employer name. Case, punctuation, a leading `@`
 * (GitHub renders an org that way) and a trailing legal form are all noise;
 * the tokens that remain are the name. Returns `null` when nothing is left,
 * when the name is a single character, or when what is left is one of the
 * things people write instead of an employer.
 *
 * Deliberately *not* a company identity: two people at "Acme" may be at two
 * different Acmes, which is why the signal this feeds is priced on the fixture
 * rather than trusted.
 */
export function companyNameKey(value: string): string | null {
  const cleaned = stripCombiningDiacritics(boundMarkRuns(value).normalize('NFKC').toLowerCase())
    .replace(/^@+/, '')
    // Marks are part of a word.
    .replace(NON_WORD, ' ')
    .trim();
  if (cleaned.length === 0) return null;
  const tokens = cleaned.split(' ').filter((t) => t.length > 0);
  while (tokens.length > 1 && COMPANY_SUFFIXES.has(tokens[tokens.length - 1] as string)) {
    tokens.pop();
  }
  const key = tokens.join(' ');
  if (key.length <= 1) return null;
  return NON_EMPLOYERS.has(key) ? null : key;
}
