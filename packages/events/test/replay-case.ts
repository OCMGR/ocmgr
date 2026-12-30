import { randomUUID } from 'node:crypto';
import { schema, type TenantTx } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { expect } from 'vitest';
import type { TestDatabase } from '../../db/test/harness.js';
import { recordEvent, recordEventsDeliverySince } from '../src/index.js';

export function record(tx: TenantTx, year: number) {
  return recordEvent(tx, {
    topic: 'member.created',
    occurredAt: new Date(`${year}-01-01`),
    data: { member_id: randomUUID(), sources: ['github'], profile: { name: 'Test' } },
  });
}

export async function checkReplay(
  t: TestDatabase,
  ws: string,
  recover: (input: {
    dry_run?: boolean;
    through_position?: string;
    since?: string;
  }) => Promise<{ throughPosition: string | null }>,
) {
  await t.db.tenant(ws, (tx) => recordEventsDeliverySince(tx, new Date('2000-01-01')));
  const since = '2001-01-01T00:00:00Z';
  expect(await recover({ dry_run: true })).toMatchObject({
    matchedTotal: 0,
    throughPosition: null,
  });
  const { late, preview } = await t.db.tenant(ws, async (tx) => {
    // Recorded first, with an earlier source time. Its commit token does
    // not get a sequence until after preview has returned.
    const late = await record(tx, 2010);
    await t.db.tenant(ws, (other) => record(other, 2024));
    await t.db.tenant(ws, (other) => record(other, 2022));
    const preview = await recover({ dry_run: true, since });
    expect(preview).toMatchObject({
      matchedTotal: 2,
      matched: 2,
      throughPosition: expect.any(String),
    });
    return { late, preview };
  });
  if (!preview.throughPosition) throw new Error('missing replay bound');
  const through_position = preview.throughPosition;
  expect(await recover({ dry_run: true, through_position })).toMatchObject({
    matched: 2,
    matchedTotal: 2,
    pendingRemaining: 3,
    throughPosition: through_position,
  });
  expect(await recover({ since, through_position })).toMatchObject({
    matched: 2,
    published: 2,
    matchedTotal: 0,
    pendingRemaining: 1,
    throughPosition: through_position,
  });
  const [waiting] = await t.db.tenant(ws, (tx) =>
    tx
      .select()
      .from(schema.outboundPublications)
      .where(eq(schema.outboundPublications.id, late.id)),
  );
  expect(waiting).toMatchObject({
    publishedAt: null,
    unpublishedAt: null,
    attempts: 0,
    publishJobId: null,
  });
  const next = await recover({ dry_run: true });
  expect(next.throughPosition).not.toBe(through_position);
  if (!next.throughPosition) throw new Error('missing second bound');
  expect(await recover({ through_position: next.throughPosition })).toMatchObject({
    published: 1,
    pendingRemaining: 0,
  });
  await t.db.tenant(ws, (tx) => record(tx, 2015));
  expect(await recover({})).toMatchObject({ published: 1, pendingRemaining: 0 });
}
