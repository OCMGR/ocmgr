import { schema, type TenantTx } from '@ocmgr/db';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
export const MigrationOrganisationAssertion = z.strictObject({
  migrationId: z.uuid(),
  sourceId: z.string(),
  source: z.literal('Common Room'),
  extractedAt: z.iso.datetime(),
  name: z.string().nullable(),
  domain: z.string(),
  matchedBy: z.literal('exact_domain'),
  reportedEmployees: z.number().nonnegative().nullable(),
  reportedContacts: z.number().nonnegative().nullable(),
});
export type MigrationOrganisationAssertion = z.infer<typeof MigrationOrganisationAssertion>;
/** Compact corporate source facts only. Full snapshots remain behind admin records --include-data. */
export async function migrationOrganisationAssertions(
  tx: TenantTx,
  domain: string | null | undefined,
): Promise<MigrationOrganisationAssertion[]> {
  if (!domain) return [];
  const r = schema.migrationRecords;
  const rows = await tx
    .selectDistinctOn([r.connectionId, r.externalKey], {
      runId: r.runId,
      sourceId: r.externalId,
      data: r.data,
    })
    .from(r)
    .where(
      and(
        eq(r.dataset, 'organizations'),
        isNull(r.redactedAt),
        sql`${r.data}->>'domain'=${domain}`,
      ),
    )
    .orderBy(r.connectionId, r.externalKey, desc(r.createdAt), desc(r.id))
    .limit(50);
  const number = (value: unknown) => {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  return rows.flatMap((row) => {
    const d = row.data;
    if (!d || typeof d.extractedAt !== 'string') return [];
    const fields = (d.customFields ?? {}) as Record<string, unknown>;
    return [
      MigrationOrganisationAssertion.parse({
        migrationId: row.runId,
        sourceId: row.sourceId,
        source: 'Common Room',
        extractedAt: d.extractedAt,
        name: typeof d.name === 'string' ? d.name : null,
        domain,
        matchedBy: 'exact_domain',
        reportedEmployees: number(fields.reported_employees ?? fields.reported_employee_count),
        reportedContacts: number(fields.reported_contactsCount ?? fields.reported_contact_count),
      }),
    ];
  });
}
