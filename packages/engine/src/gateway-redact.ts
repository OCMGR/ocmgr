import { toUSVString } from 'node:util';
import {
  EPHEMERAL_REFERENCE_RE,
  emailKey,
  MEMBER_REFERENCE_RE,
  mapEmailUrlComponents,
  maskEmailsIn,
  maskPhonesIn,
  replaceEmailsIn,
  replacePhonesIn,
} from '@ocmgr/core';
import type { TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { notErasedIdentitySql } from './erasedGuard.js';
import { RequestRefusedError } from './errors.js';

export interface GatewayInjected {
  memberId?: string;
  token?: string;
  field: string;
  value: string;
  embedded?: boolean;
}
// Preserve protocol keys while scrubbing vendor-defined extension keys in content blocks.
const contentKeys = new Set([
  'type',
  'text',
  'resource',
  'uri',
  'name',
  'title',
  'description',
  'mimeType',
  'size',
  'annotations',
  '_meta',
  'icons',
]);
const resourceKeys = new Set(['uri', 'mimeType', 'text', '_meta']);
const withheld = { type: 'text', text: 'Binary content was withheld by the Datum gateway.' };
const escapePattern = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Never traverse binary payloads; redact all other strings, including object keys/metadata. */
function walk(value: unknown, text: (s: string) => string, depth = 0): unknown {
  if (depth > 100)
    throw new RequestRefusedError('CONFLICT', 'Upstream response exceeds 100 nesting levels.');
  if (typeof value === 'string') return text(value);
  if (Array.isArray(value)) return value.map((v) => walk(v, text, depth + 1));
  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    if (
      object.type === 'image' ||
      object.type === 'audio' ||
      (object.type === 'resource' &&
        object.resource &&
        typeof object.resource === 'object' &&
        'blob' in object.resource)
    )
      return { ...withheld };
    return Object.fromEntries(
      Object.entries(object).map(([k, v]) => [text(k), walk(v, text, depth + 1)]),
    );
  }
  return value;
}
/** MCP discriminator/property names are protocol, not user text. Structured JSON remains fully traversed. */
function walkResult(value: unknown, text: (s: string) => string): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return walk(value, text);
  const result = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(result).map(([key, item]) => {
      if (key !== 'content' || !Array.isArray(item))
        return [
          ['structuredContent', 'isError', '_meta'].includes(key) ? key : text(key),
          walk(item, text),
        ];
      return [
        key,
        item.map((block: unknown) => {
          if (!block || typeof block !== 'object' || Array.isArray(block)) return walk(block, text);
          const content = block as Record<string, unknown>;
          if (
            content.type === 'image' ||
            content.type === 'audio' ||
            (content.type === 'resource' &&
              content.resource &&
              typeof content.resource === 'object' &&
              'blob' in content.resource)
          )
            return { ...withheld };
          return Object.fromEntries(
            Object.entries(content).map(([property, entry]) => [
              contentKeys.has(property) ? property : text(property),
              property === 'type'
                ? entry
                : property === 'resource' && entry && typeof entry === 'object'
                  ? Object.fromEntries(
                      Object.entries(entry).map(([name, part]) => [
                        resourceKeys.has(name) ? name : text(name),
                        walk(part, text),
                      ]),
                    )
                  : walk(entry, text),
            ]),
          );
        }),
      ];
    }),
  );
}
function outsideReferences(text: string, transform: (s: string) => string): string {
  return text
    .split(/(\{\{datum:[^{}]+\}\})/gi)
    .map((part) =>
      MEMBER_REFERENCE_RE.test(part) || EPHEMERAL_REFERENCE_RE.test(part) ? part : transform(part),
    )
    .join('');
}

function outsideEmailReferences(text: string, transform: (s: string) => string): string {
  return mapEmailUrlComponents(text, (part) => outsideReferences(part, transform));
}

const URL_RE = /\bhttps?:\/\/(?:[^\s<>"`]|﻿)+/gi;

/** One percent-encoded URL component through a pass, re-encoded only when the pass changed it. */
function encodedComponent(
  raw: string,
  query: boolean,
  pass: (s: string) => string,
  depth = 0,
): string {
  if (!raw.includes('%') && !(query && raw.includes('+'))) return pass(raw);
  // Bound adversarial nesting without returning an undecoded personal value.
  if (depth === 16) return '[value withheld]';
  const input = query ? raw.replace(/\+/g, ' ') : raw;
  let decoded: string;
  try {
    decoded = decodeURIComponent(input);
  } catch {
    // One malformed escape must not hide the valid escapes beside it.
    // Decode valid bytes even when the same run contains invalid UTF-8.
    decoded = input.replace(/(?:%[\da-f]{2})+/gi, (run) =>
      Buffer.from(run.replaceAll('%', ''), 'hex').toString('utf8'),
    );
  }
  if (decoded === raw) return pass(raw);
  // Only the outer form-query layer interprets + as a space. A decoded %2B
  // is a literal plus, including the prefix of an international phone number.
  const result = encodedComponent(decoded, false, pass, depth + 1);
  // Vendor JSON can contain a lone surrogate, which encodeURIComponent rejects.
  return result === decoded ? raw : encodeURIComponent(toUSVString(result));
}

/**
 * Vendors percent-encode what they echo into links (`ada%40example.com`,
 * `Ada%20Lovelace`, `+44…` as `%2B44…`), which no recogniser sees in its encoded
 * spelling. Decode URL components before recognising values: applying a pass
 * first would treat % as a word boundary in Ada%58, or consume a partially
 * encoded email before its real graph key can be looked up. Preserve every
 * encoding layer, and the original spelling of components that did not change.
 */
function withEncodedUrls(pass: (s: string) => string): (s: string) => string {
  return (text) => {
    if (!text.includes('%') && !text.includes('+')) return pass(text);
    const parts: string[] = [];
    let start = 0;
    for (const match of text.matchAll(URL_RE)) {
      let url = match[0];
      // Apostrophes are legal inside URLs (including mailbox names); only a
      // matching outer prose quote is a delimiter.
      if (text[match.index - 1] === "'" && url.endsWith("'")) url = url.slice(0, -1);
      // A closing prose bracket is outside the link. Keep balanced brackets
      // in the URL, including IPv6 hosts and already-redacted references.
      if (/[)\]}]$/.test(url)) {
        const excess = new Map([
          [')', url.split(')').length - url.split('(').length],
          [']', url.split(']').length - url.split('[').length],
          ['}', url.split('}').length - url.split('{').length],
        ]);
        let end = url.length;
        while (end > 0) {
          const close = url[end - 1] as string;
          const count = excess.get(close) ?? 0;
          if (count <= 0) break;
          excess.set(close, count - 1);
          end--;
        }
        url = url.slice(0, end);
      }
      parts.push(pass(text.slice(start, match.index)));
      const query = url.search(/[?#]/);
      const fragment = url.indexOf('#');
      const path = query === -1 ? url : url.slice(0, query);
      const head = path.replace(/[^/]+/g, (segment) => encodedComponent(segment, false, pass));
      parts.push(head);
      if (query !== -1)
        parts.push(
          url.slice(query).replace(/[^?#&]+/g, (parameter, offset: number) => {
            const form = url[query] === '?' && (fragment === -1 || query + offset < fragment);
            const equals = parameter.indexOf('=');
            if (equals === -1) return encodedComponent(parameter, form, pass);
            return `${encodedComponent(parameter.slice(0, equals), form, pass)}=${encodedComponent(parameter.slice(equals + 1), form, pass)}`;
          }),
        );
      start = match.index + url.length;
    }
    return parts.join('') + pass(text.slice(start));
  };
}
export function injectedScrubber(injected: readonly GatewayInjected[]): (text: string) => string {
  const values = new Map<string, GatewayInjected>();
  const ambiguous = new Set<string>();
  const requiresWordBoundary = (item: GatewayInjected) =>
    !item.embedded &&
    (['name', 'first_name', 'last_name'].includes(item.field) || item.field.startsWith('handle.'));
  const add = (item: GatewayInjected, shared = false) => {
    if (!item.value) return;
    const key = item.value.toLowerCase();
    if (shared) ambiguous.add(key);
    const first = values.get(key);
    if (!first) values.set(key, item);
    else {
      if (first.memberId !== item.memberId || first.token !== item.token) ambiguous.add(key);
      if (!requiresWordBoundary(item) && requiresWordBoundary(first))
        values.set(key, { ...first, embedded: true });
    }
  };
  for (const item of injected) add(item);
  // Piece actions and many MCP servers echo results as JSON text, where a value
  // holding quotes, backslashes, controls, non-ASCII or slashes can be escaped.
  // Generate at most four forms per original spelling, never per-character
  // combinations or aliases of aliases. Snapshot raw metadata before collisions
  // with aliases; keep every injected spelling (Unicode case folds encode differently).
  const originals = new Map(values);
  const sharedOriginals = new Set(ambiguous);
  for (const item of injected) {
    const key = item.value.toLowerCase();
    const original = originals.get(key);
    if (!original) continue;
    const json = JSON.stringify(item.value).slice(1, -1);
    // Deliberately match UTF-16 code units so astral characters become surrogate
    // pairs, as in Python ensure_ascii and PHP json_encode. Python also escapes DEL.
    const ascii = json.replace(
      /[\u007f-\uffff]/g,
      (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );
    for (const alias of new Set([
      json,
      ascii,
      json.replaceAll('/', '\\/'),
      ascii.replaceAll('/', '\\/'),
    ])) {
      add({ ...original, value: alias }, sharedOriginals.has(key));
    }
  }
  const sorted = [...values.values()].sort((a, b) => b.value.length - a.value.length);
  const regex = sorted.length
    ? new RegExp(
        sorted
          .map((item) => {
            return requiresWordBoundary(item)
              ? String.raw`(?<![\p{L}\p{N}_])${escapePattern(item.value)}(?![\p{L}\p{N}_])`
              : escapePattern(item.value);
          })
          .join('|'),
        'giu',
      )
    : null;
  return (text) =>
    outsideReferences(text, (part) =>
      regex
        ? part.replace(regex, (value) => {
            const key = value.toLowerCase();
            if (ambiguous.has(key)) return '[value withheld]';
            const item = values.get(key);
            return item
              ? item.token
                ? `{{datum:x_${item.token}}}`
                : `{{datum:${item.memberId}.${item.field}}}`
              : '[value withheld]';
          })
        : part,
    );
}
/** Pure layer composition with a single batch lookup seam, also used by unit tests. */
export async function redactGatewayResult<T>(
  result: T,
  injected: readonly GatewayInjected[],
  lookup: (keys: readonly string[]) => Promise<ReadonlyMap<string, string>>,
  ephemeral?: (
    values: readonly { kind: 'email' | 'phone'; value: string }[],
  ) => Promise<ReadonlyMap<string, string>>,
): Promise<T> {
  const redact = (value: unknown, pass: (s: string) => string) =>
    walkResult(value, withEncodedUrls(pass));
  // A resolved profile URL spans components. Preserve the existing whole-URL
  // replacement before splitting encoded links into their component values.
  const urls = injectedScrubber(injected.filter((item) => /^https?:\/\//i.test(item.value)));
  const injectedPass = withEncodedUrls(injectedScrubber(injected));
  const first = walkResult(result, (text) => injectedPass(urls(text)));
  const keys = new Set<string>();
  redact(first, (text) =>
    outsideEmailReferences(text, (part) =>
      replaceEmailsIn(part, (email) => {
        const key = emailKey(email);
        if (key) keys.add(key);
        return email;
      }),
    ),
  );
  const known = keys.size ? await lookup([...keys]) : new Map<string, string>();
  const second = redact(first, (text) =>
    outsideEmailReferences(text, (part) =>
      replaceEmailsIn(part, (email) => {
        const member = known.get(emailKey(email) ?? '');
        // Empty means graph-known but ambiguous: never turn it into a portable unknown.
        return member ? `{{datum:${member}.email}}` : member === '' ? '[email withheld]' : email;
      }),
    ),
  );
  if (!ephemeral)
    return redact(second, (text) =>
      outsideEmailReferences(text, (part) => maskPhonesIn(maskEmailsIn(part))),
    ) as T;
  const values = new Map<string, { kind: 'email' | 'phone'; value: string }>();
  redact(second, (text) =>
    outsideEmailReferences(text, (part) => {
      const emailFree = replaceEmailsIn(part, (value) => {
        values.set(`email:${value}`, { kind: 'email', value });
        return '';
      });
      replacePhonesIn(emailFree, (value) => {
        values.set(`phone:${value}`, { kind: 'phone', value });
        return '';
      });
      return part;
    }),
  );
  const tokens = values.size ? await ephemeral([...values.values()]) : new Map<string, string>();
  return redact(second, (text) =>
    outsideEmailReferences(text, (part) => {
      const emails = replaceEmailsIn(
        part,
        (value) => tokens.get(`email:${value}`) ?? '[email withheld]',
      );
      return outsideReferences(emails, (value) =>
        replacePhonesIn(value, (phone) => tokens.get(`phone:${phone}`) ?? '[phone withheld]'),
      );
    }),
  ) as T;
}
/** One indexed batch against matcher email keys, scoped by the caller's tenant. Ambiguous hits mask. */
export async function gatewayEmailMembers(
  tx: TenantTx,
  keys: readonly string[],
): Promise<Map<string, string>> {
  if (!keys.length) return new Map();
  const rows = (
    await tx.execute<{ value: string; member_id: string }>(sql`
    select distinct k.value, i.member_id from identity_keys k join identities i on i.id=k.identity_id
    where k.kind='email' and k.value = any(${sql.param([...keys])}::text[]) and ${notErasedIdentitySql(sql`i.id`)}
  `)
  ).rows;
  const found = new Map<string, Set<string>>();
  for (const row of rows) {
    const ids = found.get(row.value) ?? new Set<string>();
    ids.add(row.member_id);
    found.set(row.value, ids);
  }
  return new Map(
    [...found].map(([key, ids]) => [key, ids.size === 1 ? ([...ids][0] as string) : '']),
  );
}
