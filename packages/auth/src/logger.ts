import type { Logger } from '@better-auth/core/env';
import { stripTrailingCharacters } from '@ocmgr/core';
import type { LogFn } from './mailer.js';

/** Longest first line forwarded; a diagnostic, not a payload. */
const MAX_MESSAGE = 200;

const REDACTED = '[redacted]';

/**
 * Keys whose value is a credential (`code: 482913`, `token abc123de`) or a
 * person's data (`name: Ada Lovelace`) wherever they appear. Whole words.
 */
const SECRET_KEYS =
  'publicKey|public_key|challenge|userHandle|user_handle|credentialID|credential_id|clientDataJSON|authenticatorData|attestationObject|backupCodes|backup_codes|totpURI|totp_uri|clientSecret|client_secret|oidcConfig|oidc_config|domainVerificationToken|code|otp|passcode|pin|token|secret|password|passwd|apikey|api_key|key|state|nonce|signature|sig|verifier|ticket|credential|session|cookie';
const SECRET_KEY = new RegExp(`^(?:${SECRET_KEYS})$`, 'i');
const PERSON_KEYS = 'name|username|user|login|email|handle|display_?name|first_?name|last_?name';
const PERSON_KEY = new RegExp(`^(?:${PERSON_KEYS})$`, 'i');

/** An email address, anywhere in a word. */
const EMAIL = /[\w.%+-]+@[\w-]+(\.[\w-]+)+/;

/** A sanitised URL set aside so the word rules cannot eat its path. */
const HELD = /\uE000(\d+)\uE000/g;
const isHeld = (text: string) => /^\uE000\d+\uE000$/.test(text);

/**
 * Whether one word or path segment could be a token, an id or a code rather
 * than a word: a letter–digit mix of eight or more characters (a short token,
 * a UUID, a hex digest), four or more digits (a one-time code, a numeric id),
 * or a run of twenty or more that is not words joined by `-`, `_` or `.`.
 */
function looksLikeToken(word: string): boolean {
  if (/\d/.test(word) && /[A-Za-z]/.test(word) && word.length >= 8) return true;
  // Four digits and up: a one-time code is as short as four.
  if (/^\d{4,}$/.test(word)) return true;
  return word.length >= 20 && !/^[a-z]+([-_.][a-z]+)*$/i.test(word);
}

/**
 * A dotted configuration path (`advanced.ipAddress.ipAddressHeaders`,
 * `emailAndPassword.sendResetPassword`): two or more camelCase words joined by
 * dots. It is the actionable part of a misconfiguration warning, so it is kept
 * whatever its length. camelCase means no two capitals in a row and none at
 * the end, which a random mixed-case token almost never manages.
 */
function isConfigPath(run: string): boolean {
  return /^[a-z]+(?:[A-Z][a-z]+)*(?:\.[a-z]+(?:[A-Z][a-z]+)*)+$/.test(
    stripTrailingCharacters(run, '.'),
  );
}

/**
 * Words that follow a credential key with no separator in Better Auth's own
 * messages (`token expired`, `state mismatch`, `secret is required`). After a
 * credential key any other letters-only word is taken for the value
 * (`token abcdef`, `the state is xyzzyq`) and goes.
 */
const KEY_FOLLOWERS = new Set(
  (
    'a an and are appears already binding cache cannot challenge claim could data ' +
    'deletion did disabled does enabled endpoint error exchange expired expires failed for found from ' +
    'function has hosted id in integration invalid isn is length missing mismatch must not of ' +
    'options or package provided refresh replay required revocation rotation should storage subject ' +
    'the to too type value verification verifier was were with without account ' +
    'code cookie key nonce otp password secret session state token'
  ).split(' '),
);

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * A URL as its origin and path: userinfo, query and fragment go, and so does
 * any path segment that looks like a token (a magic-link or reset token, an
 * id), is 32 characters or more, or holds an email address. What is left is
 * what an operator compares with their configuration.
 */
function sanitiseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return REDACTED;
  }
  const origin = url.origin !== 'null' ? url.origin : `${url.protocol}//${url.host}`;
  const path = url.pathname
    .split('/')
    .map((segment) => {
      const decoded = decodeSegment(segment);
      // An address is a person's data wherever it sits; and a segment of 32
      // or more is a token whatever its letters (a magic-link token is 32 of
      // a-z and A-Z), as it is outside a URL.
      if (EMAIL.test(decoded)) return '[email]';
      return looksLikeToken(decoded) || decoded.length >= 32 ? REDACTED : segment;
    })
    .join('/');
  // `new URL` gives a bare origin a path of `/`; show what was written.
  const wrotePath = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*\//i.test(raw);
  return `${origin}${path === '/' && !wrotePath ? '' : path}`;
}

/**
 * The first line of a dependency's string message, with everything that can
 * carry a credential or a person's data taken out.
 *
 * `Invalid callbackURL`, `Provider not found` and `Failed to get user info` are
 * what an operator needs to find a proxy or origin misconfiguration, so the
 * words stay, and so do a URL's origin and path: the path is what an
 * `Invalid callbackURL` is about. What goes: a URL's query
 * string, fragment and userinfo (an OAuth `code`, a magic-link token) and any
 * path segment that looks like a token; `name=value` pairs (cookies, form
 * fields); JSON `"key": value` values; anything quoted (a provider id after
 * `provider` excepted); the value after a credential or personal key (`code:
 * 482913`, `otp 482913`, `token abcdef`, `name: Ada Lovelace`); a bearer
 * credential; an email address; and any word that looks like a token or an
 * id, a dotted config path excepted. A line that reads like a driver's failure
 * — SQL and its parameters — is dropped whole, because its values cannot be
 * told apart from its words.
 *
 * This forwards operator diagnostics, so a doubtful value goes: a dropped
 * provider id costs an operator a moment, a leaked code costs somebody their
 * account.
 */
export function sanitiseAuthMessage(message: unknown): string | undefined {
  if (typeof message !== 'string') return undefined;
  const first = message.split(/\r?\n/, 1)[0]?.trim() ?? '';
  if (first === '') return undefined;
  // SQL is matched by statement shape, not by its verbs anywhere in a line:
  // `Failed to delete session from database` and "to delete a role. Either set
  // an active org id" are Better Auth's own words.
  if (
    /failed query|params:|\bselect\b[\s\S]*\bfrom\b|\binsert\s+into\b|\bupdate\s+["\w.]+\s+set\b|\bdelete\s+from\b/i.test(
      first,
    )
  )
    return undefined;
  const urls: string[] = [];
  const hold = (text: string) => `\uE000${urls.push(text) - 1}\uE000`;
  const quoted = (q: string) => (inner: string) =>
    isHeld(inner) || inner === REDACTED ? `${q}${inner}${q}` : `${q}${REDACTED}${q}`;
  const cleaned = first
    .replace(/[\uE000]/g, '')
    .replace(/\b(bearer|basic)\s+\S+/gi, `$1 ${REDACTED}`)
    // A backtick ends a URL: Better Auth quotes its docs links in them.
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`]*/gi, (match) => {
      const [, url = match, tail = ''] = /^(.*?)([.,;:!?)\]]*)$/.exec(match) ?? [];
      return hold(sanitiseUrl(url)) + tail;
    })
    // JSON: the key stays, the value goes.
    .replace(/"([\w.-]+)"\s*:\s*("(?:[^"\\]|\\.)*"|-?\d[\w.+-]*|true|false)/g, `"$1":"${REDACTED}"`)
    // Anything else quoted, except a key-shaped word before a colon, and a
    // provider id after `provider` (`Failed to create logout URL for provider
    // "okta"`), which is the operator's configuration, not a person's.
    .replace(
      /(\bprovider\s+)?"((?:[^"\\]|\\.)*)"(\s*:)?/gi,
      (m, provider: string | undefined, inner: string, colon?: string) => {
        if (colon !== undefined && /^[\w.-]+$/.test(inner)) return m;
        if (provider !== undefined && /^[\w.-]{1,40}$/.test(inner) && !looksLikeToken(inner))
          return m;
        return (provider ?? '') + quoted('"')(inner) + (colon ?? '');
      },
    )
    // Single quotes the same, `{'code': 'abc'}` included.
    .replace(
      /(^|[\s(:=,[{])'([^'\n]*)'(\s*:)?(?=$|[\s),.;:\]}])/g,
      (m, lead: string, inner: string, colon: string | undefined, at: number, all: string) =>
        // A key only inside braces: `schema 'name':` in prose is a value.
        colon !== undefined &&
        /^[\w.-]+$/.test(inner) &&
        /[{,]\s*$/.test(all.slice(0, at + lead.length))
          ? m
          : lead + quoted("'")(inner) + (colon ?? ''),
    )
    .replace(new RegExp(EMAIL.source, 'g'), '[email]')
    .replace(/\b([\w.-]+)=[^\s;,&]*/g, `$1=${REDACTED}`)
    // A personal key's value can be several words: it runs to the next delimiter.
    .replace(new RegExp(`\\b(${PERSON_KEYS})(\\s*:\\s*)[^,;)\\uE000]+`, 'gi'), `$1$2${REDACTED}`)
    // A credential key's value goes, unless it is one of Better Auth's own
    // words: 'Reset Password: User not found' names a person key, not a
    // password.
    .replace(
      new RegExp(`\\b(${SECRET_KEYS})(\\s*:\\s*)([^\\s,;)\\uE000]+)`, 'gi'),
      (m, key: string, colon: string, word: string) =>
        /^[A-Za-z]+$/.test(word) && (KEY_FOLLOWERS.has(word.toLowerCase()) || PERSON_KEY.test(word))
          ? m
          : `${key}${colon}${REDACTED}`,
    )
    // After a key with no separator, or with `is`, only a value-shaped word
    // goes: `otp 482913`, `token abc123de` and `the code is 482913`, but not
    // `token expired` or `password is not enabled`, which are Better Auth's
    // own words and the part an operator needs.
    .replace(
      new RegExp(`\\b(${SECRET_KEYS}|${PERSON_KEYS})(\\s+(?:is\\s+)?)([^\\s,;)\\uE000]+)`, 'gi'),
      (m, key: string, space: string, word: string) =>
        !word.includes(REDACTED) &&
        (/\d/.test(word) ||
          looksLikeToken(word) ||
          (SECRET_KEY.test(key) &&
            /^[A-Za-z]+$/.test(word) &&
            !KEY_FOLLOWERS.has(word.toLowerCase())))
          ? `${key}${space}${REDACTED}`
          : m,
    )
    .replace(/[A-Za-z0-9_\-+/=.]{32,}/g, (run) => (isConfigPath(run) ? run : REDACTED))
    .replace(/[\w.+-]+/g, (word) => (looksLikeToken(word) ? REDACTED : word))
    .replace(HELD, (_m, i: string) => urls[Number(i)] ?? REDACTED)
    .slice(0, MAX_MESSAGE)
    .trim();
  return cleaned === '' ? undefined : cleaned;
}

/** Dependency arguments can contain queries, cookies or provider tokens: never forwarded. */
export function authLogger(log?: LogFn): Logger {
  return {
    log(level, message, ...args: unknown[]) {
      // Some dependency calls pass the Error as the first argument, despite
      // the logger's string signature. Never forward that argument either.
      const error = [message, ...args].find((value) => value instanceof Error);
      const text = sanitiseAuthMessage(message);
      const fields = {
        level,
        ...(text !== undefined ? { message: text } : {}),
        ...(error instanceof Error
          ? {
              error_class:
                error instanceof TypeError
                  ? 'TypeError'
                  : error instanceof RangeError
                    ? 'RangeError'
                    : 'Error',
            }
          : {}),
      };
      if (log) log('authentication diagnostic', fields);
      else console.error('[ocmgr] authentication diagnostic', fields);
    },
  };
}
