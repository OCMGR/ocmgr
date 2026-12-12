/**
 * `observations.value_norm` per field: the matching-key form of a value. Derived,
 * never user-facing; the survivorship and trigram indexes read it.
 */
import {
  canonicalUrl,
  FREEMAIL_DOMAINS,
  IDNA_IGNORED_PATTERN,
  normaliseEmail,
  normaliseHandle,
  normaliseName,
  type ObservationField,
  xrefKey,
} from '@ocmgr/core';
import { type SQL, sql } from 'drizzle-orm';

/**
 * The domain half of an address, in SQL, matching `emailDomain` in core.
 *
 * Core splits on the **last** `@` and lowercases; `split_part(v, '@', 2)` takes
 * the text after the *first* one, so it would disagree on values that fail
 * `normaliseEmail` and keep their raw form in `value_norm`. For `a@b@acme.io`,
 * it would return "b" instead of "acme.io" and mint `domain:b` as an organisation.
 *
 * Everything that asks a database "which company is this address at" goes
 * through here so that there is only the one answer.
 */
export function emailDomainSql(column: SQL): SQL {
  return sql`lower(substring(${column} from '@([^@]+)$'))`;
}

// Comparing both DNS spellings avoids a suffix rewrite on every row of a rebuild.
const freemailHosts = [...FREEMAIL_DOMAINS].flatMap((host) => [host, `${host}.`]);

/** Match core's freemail exclusion without changing the domain kept on the organisation. */
export function corporateDomainSql(domain: SQL): SQL {
  const host = sql`btrim(${domain})`;
  // ASCII needs only case folding. C collation keeps the Unicode ranges in code-point order.
  const folded = sql`case when octet_length(${host}) = length(${host}) then ${host}
    else replace(normalize(regexp_replace(${host} collate "C", ${IDNA_IGNORED_PATTERN}, '', 'g'), NFKC), '。', '.') end`;
  return sql`lower(${folded}) <> all(${sql.param(freemailHosts)}::text[])`;
}

export function valueNorm(field: ObservationField, value: string): string {
  switch (field) {
    case 'xref':
    case 'xref_mention':
      return xrefKey(value) ?? value.trim();
    case 'name':
      return normaliseName(value);
    case 'handle':
      return normaliseHandle(value);
    case 'email':
    case 'commit_email':
      return normaliseEmail(value, { storedSpelling: true }) ?? value.trim().toLowerCase();
    case 'url':
    case 'profile_url':
      return canonicalUrl(value) ?? value.trim().toLowerCase();
    default:
      return value.trim().toLowerCase();
  }
}
