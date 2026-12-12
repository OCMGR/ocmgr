/**
 * An organisation reference as the `key` column holds it.
 *
 * `derivationSql` lower-cases both halves of every key it writes —
 * `domain:acme.io`, `github:acme` — so a stored key is only ever lower case.
 * What varies is what the *caller* is holding: a domain copied out of an email
 * signature can be `domain:Acme.io`. One helper normalises it at every place a
 * caller's string is compared to `key`, so `/api/v2` and `/v1` cannot answer
 * the same question differently. A uuid passes through it unharmed, which is
 * why the id branch needs no separate rule.
 */
export function organisationKeyOf(raw: string): string {
  return raw.trim().toLowerCase();
}
