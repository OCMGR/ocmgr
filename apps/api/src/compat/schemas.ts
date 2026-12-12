/**
 * Common Room's Core API v1 request bodies, in Zod.
 *
 * These mirror Common Room's Core API v1 specification
 * (`apps/api/test/fixtures/commonroom/core-api-v1.openapi.json`), and
 * `test/compat-contract.test.ts` is what keeps them honest: it feeds the
 * examples from the vendored spec through these schemas and fails if we would
 * reject a documented body.
 *
 * They are deliberately **loose**. This is somebody else's API and the job is
 * to accept what their clients already send, so: unknown keys pass through
 * rather than 400 (a room that added a field last week must not break),
 * `nullable` really means null is fine, and a `discriminator` that their spec
 * examples show as the number 1234 is accepted as a number *or* a string.
 * Strictness here would buy correctness we do not need and cost the one
 * property that matters — that an existing integration keeps working when the
 * base URL changes.
 */
import { z } from 'zod';

/**
 * Loose is not unbounded.
 *
 * Everything above is about accepting what their clients send; these three
 * numbers are about what a *hostile* client can make one request cost. The
 * whole-body ceiling in `body.ts` caps the bytes, but a megabyte of JSON is
 * still tens of thousands of array entries, and each pushed tag becomes a row
 * in `tags` that nobody asked for. So the arrays are bounded here, well above
 * anything the documented examples show, and a body over the bound is a 400
 * naming the field rather than a workspace full of junk labels.
 *
 * A string over `MAX_FIELD_CHARS` is *truncated* rather than refused: a
 * migrating customer's overlong bio should land as an overlong bio, not fail
 * the push. An array over its bound is refused, because dropping the tail
 * silently would lose data the caller believes it sent.
 */
export const MAX_FIELD_CHARS = 8_192;
export const MAX_TAGS = 200;
export const MAX_CUSTOM_FIELDS = 200;
export const MAX_EXTERNAL_PROFILES = 100;

/** Bounded, and truncated rather than rejected; see above. */
const bounded = z
  .string()
  .transform((v) => (v.length > MAX_FIELD_CHARS ? v.slice(0, MAX_FIELD_CHARS) : v));

/** Their `nullable: true` fields: absent, null and a value are all legal. */
const nullableString = bounded.nullish();

const handleRef = z.object({ type: z.string().optional(), value: bounded }).nullish();

const ApiTagAssignment = z.object({
  type: z.enum(['id', 'name']).optional(),
  id: bounded.optional(),
  name: bounded.optional(),
});

/** Their custom-field value: one of six scalar types, or an array of them. */
const customFieldValue = z.union([
  bounded,
  z.number(),
  z.boolean(),
  z.array(z.unknown()).max(MAX_CUSTOM_FIELDS),
]);

const ApiCustomField = z.object({
  id: z.union([z.number(), bounded]),
  value: z.object({ type: z.string().optional(), value: customFieldValue.nullish() }).nullish(),
});

export const ApiUserSchema = z.looseObject({
  id: z.union([bounded, z.number()]).transform(String),
  fullName: nullableString,
  firstName: nullableString,
  lastName: nullableString,
  username: nullableString,
  avatarUrl: nullableString,
  bio: nullableString,
  // Not `z.email()`. Their spec says `format: email`, but formats are
  // annotations, and rejecting a real address our regex disliked would fail the
  // request rather than the field. A malformed address becomes an unverified
  // observation that matches nothing, which is the right amount of harm.
  email: nullableString,
  linkedin: handleRef,
  github: handleRef,
  twitter: handleRef,
  discord: z
    .object({
      type: z.string().optional(),
      username: bounded.optional(),
      discriminator: z.union([bounded, z.number()]).nullish(),
    })
    .nullish(),
  externalProfiles: z
    .array(z.object({ url: bounded, name: bounded.optional() }))
    .max(MAX_EXTERNAL_PROFILES)
    .nullish(),
  roleAtCompany: nullableString,
  titleAtCompany: nullableString,
  companyName: nullableString,
  companyDomain: nullableString,
  country: nullableString,
  city: nullableString,
  region: nullableString,
  rawLocation: nullableString,
  tags: z.array(ApiTagAssignment).max(MAX_TAGS).nullish(),
  customFields: z.array(ApiCustomField).max(MAX_CUSTOM_FIELDS).nullish(),
});

export type ApiUser = z.infer<typeof ApiUserSchema>;

/**
 * Their `TextContent` / `MarkdownContent`: `{type: 'text' | 'markdown', value}`.
 * `text` and `markdown` are accepted as aliases for `value` because that is the
 * shape people reach for from the field names, and refusing it would fail a
 * request over a key we can read perfectly well.
 */
const contentBlock = z
  .looseObject({
    type: z.string().optional(),
    value: bounded.optional(),
    text: bounded.optional(),
    markdown: bounded.optional(),
  })
  .nullish();

export const ApiActivitySchema = z.looseObject({
  id: z.union([bounded, z.number()]).transform(String),
  activityType: bounded,
  user: ApiUserSchema,
  activityTitle: contentBlock,
  content: contentBlock,
  timestamp: z.string().nullish(),
  url: nullableString,
  tags: z.array(ApiTagAssignment).max(MAX_TAGS).nullish(),
  parentActivity: z
    .object({
      id: z.union([bounded, z.number()]).transform(String),
      activityType: bounded,
    })
    .nullish(),
  subSource: z.object({ type: z.string().optional(), name: bounded }).nullish(),
});

export type ApiActivity = z.infer<typeof ApiActivitySchema>;

/** The five lookup keys `GET /members` accepts. Exactly one must be given. */
export const CONTACT_LOOKUP_KEYS = ['email', 'twitter', 'github', 'linkedin', 'discord'] as const;
export type ContactLookupKey = (typeof CONTACT_LOOKUP_KEYS)[number];
