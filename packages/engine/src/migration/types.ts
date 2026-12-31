import { z } from 'zod';

export const MIGRATION_DATASETS = [
  'contacts',
  'organizations',
  'activities',
  'tags',
  'segments',
  'customFields',
  'memberships',
  'providers',
] as const;
export const MigrationDataset = z.enum(MIGRATION_DATASETS);
export type MigrationDataset = z.infer<typeof MigrationDataset>;
export const MigrationTransport = z.enum(['rest', 'mcp', 'bundle']);
export type MigrationTransport = z.infer<typeof MigrationTransport>;
const text = z.string().max(16384);
const id = z.string().min(1).max(2048);
// JSON is validated at the boundary without exposing Zod's recursive lazy union
// to the OpenAPI generator (which cannot expand recursive anonymous schemas).
const JsonValue = z
  .unknown()
  .refine((value) => z.json().safeParse(value).success, 'Expected a JSON value') as z.ZodType<
  z.infer<ReturnType<typeof z.json>>
>;
const fields = z.record(id, JsonValue);
export const MigrationAccount = z.strictObject({
  provider: id,
  id: id.optional(),
  url: z.httpUrl().optional(),
  handle: text.optional(),
});
export const MigrationRecord = z
  .strictObject({
    version: z.literal(1),
    dataset: MigrationDataset,
    id,
    aliases: z.array(id).max(1000).default([]),
    extractedAt: z.iso.datetime(),
    name: text.optional(),
    emails: z.array(z.email()).max(1000).default([]),
    accounts: z.array(MigrationAccount).max(1000).default([]),
    attributes: z
      .record(id, text)
      .refine(
        (attrs) =>
          Object.keys(attrs).every((key) =>
            [
              'title',
              'company',
              'company_domain',
              'avatar_url',
              'bio',
              'website',
              'joined_at',
              'reported_last_activity',
              'location',
              'location_city',
              'location_region',
              'location_country',
            ].includes(key),
          ),
        'Only normalized community profile attributes are accepted',
      )
      .default({}),
    customFields: fields.default({}),
    tags: z.array(text).max(1000).default([]),
    tagIds: z.array(id).max(1000).default([]),
    segmentIds: z.array(id).max(1000).default([]),
    definition: z
      .strictObject({
        entityTypes: z.array(z.enum(['contact', 'organization', 'object'])).default([]),
        valueType: z.enum(['string', 'url', 'int', 'number', 'date', 'boolean', 'enum']).optional(),
        description: text.optional(),
        dynamic: z.boolean().default(false),
      })
      .optional(),
    segments: z.array(text).max(1000).default([]),
    contactId: id.optional(),
    organizationId: id.optional(),
    domain: text.optional(),
    occurredAt: z.iso.datetime().optional(),
    activityType: text.optional(),
    provider: text.optional(),
    sourceEventId: id.optional(),
    sourceContainer: text.optional(),
    subSources: z.array(text).max(1000).default([]),
    url: z.httpUrl().optional(),
    // A membership row names a contact/organization and a segment or tag.
    membership: z
      .strictObject({ kind: z.enum(['tag', 'segment', 'organization']), targetId: id })
      .optional(),
    warnings: z.array(text).max(100).default([]),
  })
  .superRefine((record, ctx) => {
    const { bio, website } = record.attributes;
    if (record.dataset !== 'contacts' && (bio !== undefined || website !== undefined))
      ctx.addIssue({ code: 'custom', message: 'Only contacts can carry a bio or website.' });
    if (website !== undefined && !z.httpUrl().safeParse(website).success)
      ctx.addIssue({ code: 'custom', message: 'Website must be an HTTP or HTTPS URL.' });
    if (record.dataset === 'activities' && Object.keys(record.customFields).length)
      ctx.addIssue({ code: 'custom', message: 'Activities cannot carry custom content fields.' });
    if (
      Object.keys(record.customFields).some((key) =>
        /content|body|phone|spark|lead.?score|token|secret|password/i.test(key),
      )
    )
      ctx.addIssue({
        code: 'custom',
        message: 'Private or sales-generated custom fields are excluded.',
      });
  });
export type MigrationRecord = z.infer<typeof MigrationRecord>;
export const MigrationPage = z.strictObject({
  records: z.array(MigrationRecord).max(1000),
  nextCursor: z.string().min(1).max(16384).nullable(),
  total: z.number().int().nonnegative().nullable(),
  warnings: z.array(text).default([]),
  rejected: z.number().int().nonnegative().default(0),
});
export type MigrationPage = z.infer<typeof MigrationPage>;
export const DatasetCapability = z.strictObject({
  dataset: MigrationDataset,
  transport: MigrationTransport,
  status: z.enum(['available', 'unavailable', 'unverified']),
  reason: text.optional(),
  fields: z.array(text).default([]),
  sampled: z.number().int().nonnegative().default(0),
  total: z.number().int().nonnegative().nullable().default(null),
  pagination: z.enum(['verified', 'single-page', 'unverified']).default('unverified'),
  oldestActivity: z.iso.datetime().nullable().default(null),
});
export type DatasetCapability = z.infer<typeof DatasetCapability>;
export const MigrationInspection = z.strictObject({
  sourceWorkspace: id,
  checkedAt: z.iso.datetime(),
  datasets: z.array(DatasetCapability),
  warnings: z.array(text),
});
export type MigrationInspection = z.infer<typeof MigrationInspection>;
export const MigrationBundleManifest = z.strictObject({
  version: z.literal(1),
  sourceWorkspace: id,
  extractedAt: z.iso.datetime(),
  files: z
    .array(
      z.strictObject({
        name: z
          .string()
          .min(1)
          .max(240)
          .regex(/^[a-zA-Z0-9_.-]+$/),
        dataset: MigrationDataset,
        format: z.enum(['jsonl', 'csv', 'cli-json']),
        dialect: z.enum(['normalized', 's3', 'product', 'api', 'cli']),
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
        records: z.number().int().nonnegative().optional(),
        complete: z.boolean(),
        segment: text.optional(),
        customColumns: z.array(text).default([]),
      }),
    )
    .min(1)
    .max(10000),
  coverage: z
    .array(
      z.strictObject({
        dataset: MigrationDataset,
        complete: z.boolean(),
        note: text,
      }),
    )
    .default([]),
});
export type MigrationBundleManifest = z.infer<typeof MigrationBundleManifest>;
export interface MigrationSource {
  readonly transport: MigrationTransport;
  workspace(): Promise<string>;
  page(
    dataset: MigrationDataset,
    cursor: string | null,
    options?: { oldest?: boolean },
  ): Promise<MigrationPage>;
  capabilities?(): Promise<Partial<Record<MigrationDataset, string[]>>>;
  close?(): Promise<void>;
}

export { MigrationSourceError } from '../errors.js';
