import { schema, type TenantTx } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import type { PgInsertValue } from 'drizzle-orm/pg-core';

type PublicationFixture = PgInsertValue<typeof schema.outboundEvents> & {
  deliveryBodyChanged?: boolean | null;
};

/** Seed historical publication shapes without invoking the legacy UPDATE bridge. */
export async function insertPublicationFixtures(
  tx: TenantTx,
  values: PublicationFixture[],
): Promise<{ id: string }[]> {
  const rows: { id: string }[] = [];
  for (const value of values) {
    const {
      attempts,
      publishJobId,
      publishClaimedAt,
      publishedAt,
      unpublishedAt,
      publishStoppedAt,
      lastError,
      deliveryBodyChanged,
      ...body
    } = value;
    const [row] = await tx
      .insert(schema.outboundEvents)
      .values(body)
      .returning({ id: schema.outboundEvents.id });
    if (!row) throw Error('Missing event fixture');
    const state = Object.fromEntries(
      Object.entries({
        attempts,
        publishJobId,
        publishClaimedAt,
        publishedAt,
        unpublishedAt,
        publishStoppedAt,
        lastError,
      }).filter(([, v]) => v !== undefined),
    );
    if (Object.keys(state).length) {
      await tx
        .update(schema.outboundPublications)
        .set(state)
        .where(eq(schema.outboundPublications.id, row.id));
    }
    // A pre-cutover fixture may have no original-body evidence. The first-attempt
    // trigger runs on UPDATE, so restore this historical marker separately.
    if (Object.keys(state).length || deliveryBodyChanged !== undefined) {
      await tx
        .update(schema.outboundPublications)
        .set({ deliveryBodyChanged: deliveryBodyChanged ?? null })
        .where(eq(schema.outboundPublications.id, row.id));
    }
    rows.push(row);
  }
  return rows;
}
