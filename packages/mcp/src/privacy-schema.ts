import { MEMBER_REFERENCE_RE } from '@ocmgr/core';
import { z } from 'zod';

export type PrivacyPath = string | { readonly path: string; readonly id: string };
/**
 * A call an agent channel may not make, checked before the handler runs, so
 * nothing is written, minted or sent first (ADR 0047).
 *
 * - `file`: the answer is a file or rendered content (CSV, SVG, PNG, a path on
 *   the server) that the projection cannot inspect.
 * - `egress`: it adds or retargets a place community data is delivered to.
 * - `disclosure`: it widens what reaches agents or outbound events.
 * - `credential`: it mints a credential that would not follow agent privacy.
 */
export interface AgentRefusal {
  readonly kind: 'file' | 'egress' | 'disclosure' | 'credential';
  /** Refuse only when one of these parsed inputs holds one of these values; omitted refuses every call. */
  readonly when?: { readonly input: readonly string[]; readonly in: readonly unknown[] };
  /** `any` refuses on every agent channel, `standard` included; by default only masked and pseudonymous. */
  readonly modes?: 'any';
}
type Refusable = { readonly refuse?: readonly AgentRefusal[] };
export type ToolPrivacy =
  | ({ readonly none: string } & Refusable)
  | ({
      /** Output page cursor containing source-chosen text, paired with the tool's cursor input. */
      readonly privateCursor?: string;
      readonly members?: readonly PrivacyPath[];
      readonly identities?: readonly PrivacyPath[];
      readonly organisations?: readonly string[];
      readonly organisationKeys?: readonly string[];
      readonly freeText?: readonly string[];
      readonly customFields?: readonly string[];
      /** Structured open JSON: recursively discover member/identity ids and project its objects. */
      readonly opaque?: readonly string[];
      /** Unstructured payloads with no trustworthy graph binding cannot be safely projected. */
      readonly withhold?: readonly string[];
      readonly directMessages?: readonly string[];
      /** Definition names (tags/custom fields) are not the member's name. */
      readonly preserve?: readonly string[];
    } & Refusable);
/**
 * Added beside a member-bearing object's own keys, never over them: an activity
 * already has a `ref` (its URL or channel) and an account its `label`.
 */
export const MemberReference = {
  memberRef: z
    .string()
    .regex(MEMBER_REFERENCE_RE)
    .meta({ pattern: MEMBER_REFERENCE_RE.source })
    .optional(),
  memberLabel: z.string().optional(),
  memberResolvable: z.array(z.string()).optional(),
};
export const MEMBER_REFERENCE_KEYS = new Set(Object.keys(MemberReference));
export const MEMBER_IDENTITY_KEYS = new Set([
  'name',
  'fullName',
  'full_name',
  'displayName',
  'display_name',
  'firstName',
  'lastName',
  'first_name',
  'last_name',
  'handle',
  'handles',
  'label',
  'externalId',
  'external_id',
  'username',
  'avatarUrl',
  'avatar_url',
  'profileUrl',
  'profile_url',
  'title',
  'company',
  'location',
  'city',
  'country',
  'region',
  'countryCode',
  'country_code',
  'latitude',
  'longitude',
  'emails',
  'emailsMasked',
  'emails_masked',
  'masked_emails',
  'email',
  'urls',
  'profile',
  'provenance',
  'actor',
  'actorName',
  'actorTitle',
  'actorOrganisation',
  'connectionName',
  'aLabel',
  'bLabel',
  'candidateLabel',
]);
export const ORGANISATION_PRIVATE_KEYS = new Set([
  'name',
  'key',
  'domain',
  'logo',
  'logoUrl',
  'githubLogin',
  'github_login',
  'organisationName',
]);
export const pathOf = (path: PrivacyPath) => (typeof path === 'string' ? path : path.path);
export const pathParts = (path: string) => path.match(/[^.[\]]+|\[\]/g) ?? [];

/** Apply a change to a schema path, retaining optionality, nullability and union branches. */
function atSchema(
  schema: z.ZodType,
  parts: string[],
  update: (s: z.ZodType) => z.ZodType,
): z.ZodType {
  if (schema instanceof z.ZodOptional)
    return atSchema(schema.unwrap() as z.ZodType, parts, update).optional();
  if (schema instanceof z.ZodNullable)
    return atSchema(schema.unwrap() as z.ZodType, parts, update).nullable();
  if (schema instanceof z.ZodUnion)
    return z.union(
      schema.options.map((s) => atSchema(s as z.ZodType, parts, update)) as [
        z.ZodType,
        z.ZodType,
        ...z.ZodType[],
      ],
    );
  if (!parts.length) return update(schema);
  const [head, ...tail] = parts;
  if (head === '[]' && schema instanceof z.ZodArray)
    return z.array(atSchema(schema.element as z.ZodType, tail, update));
  if (head && schema instanceof z.ZodObject && schema.shape[head])
    return schema.safeExtend({ [head]: atSchema(schema.shape[head], tail, update) });
  return schema;
}
/** Schemas document the optional references and withheld fields; standard values are untouched. */
export function privacyOutputSchema<O extends z.ZodType>(output: O, privacy: ToolPrivacy): O {
  if ('none' in privacy) return output;
  let schema: z.ZodType = output;
  const memberPaths = [...(privacy.members ?? []), ...(privacy.identities ?? [])].map(pathOf);
  for (const path of [...memberPaths, ...(privacy.organisations ?? [])]) {
    const member = memberPaths.includes(path);
    schema = atSchema(schema, pathParts(path), (s) => {
      if (!(s instanceof z.ZodObject)) return s;
      const changes: Record<string, z.ZodType> = member ? { ...MemberReference } : {};
      for (const [key, value] of Object.entries(s.shape)) {
        if (
          (member ? MEMBER_IDENTITY_KEYS : ORGANISATION_PRIVATE_KEYS).has(key) &&
          !privacy.preserve?.includes(key)
        )
          changes[key] = (value as z.ZodType).safeParse(null).success
            ? (value as z.ZodType)
            : (value as z.ZodType).optional();
      }
      return s.safeExtend(changes);
    });
  }
  for (const path of privacy.customFields ?? [])
    schema = atSchema(schema, pathParts(path), (s) => {
      if (s instanceof z.ZodRecord)
        return z.record(s.keyType, (s.valueType as z.ZodType).nullable());
      return s;
    });
  for (const path of [...(privacy.withhold ?? []), ...(privacy.organisationKeys ?? [])])
    schema = atSchema(schema, pathParts(path), (s) => s.optional());
  return schema as O;
}
