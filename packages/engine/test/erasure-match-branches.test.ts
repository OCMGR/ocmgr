/**
 * The two attribution branches of the link and reason scrub that the main
 * erasure tests do not reach:
 *
 * - **the window**: a manual link drawn between two accounts that are not the
 *   person's, whose evidence names the person's member as one of the two it
 *   merged — attributed by the time-window rule labels follow;
 * - **a twin**: the person's account read again by a second connection to the
 *   same source and sitting on a live member, whose links quote
 *   the same values.
 */
import type { ObservationField } from '@ocmgr/core';
import { link, schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { ingest, rebuildKeys } from '../src/index.js';
import { redactMember } from '../src/redact.js';

const T0 = '2026-09-01T00:00:00.000Z';
const NAME = 'Ada Lovelace';

describe.skipIf(databaseUrl() === null)('erasure: window and twin attribution', () => {
  let t: TestDatabase;
  let ws: string;
  const ids: Record<string, string> = {};
  let windowLink = '';
  let twinLink = '';
  let bystanderLink = '';

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    const memberId = await t.db.tenant(ws, async (tx) => {
      const a = await seedConnection(tx, 'github');
      const b = await seedConnection(tx, 'github');
      for (const [connectionId, accounts] of [
        [a, ['ada', 'q1', 'n1', 'x1', 'x2']],
        [b, ['ada', 't2']],
      ] as const) {
        const runId = await seedIngestRun(tx, connectionId);
        const fragment = (externalId: string, field: ObservationField, value: string) => ({
          source: 'github' as const,
          connectionId,
          externalId,
          field,
          value,
          verified: false,
          observedAt: T0,
          ingestRunId: runId,
        });
        await ingest(tx, {
          connectionId,
          ingestRunId: runId,
          fragments: accounts.map((x) => fragment(x, 'name', x === 'ada' ? NAME : `Person ${x}`)),
          activities: [],
        });
        for (const r of await tx
          .select({ id: schema.identities.id, externalId: schema.identities.externalId })
          .from(schema.identities)
          .where(eq(schema.identities.connectionId, connectionId)))
          ids[`${connectionId === a ? 'a' : 'b'}:${r.externalId}`] = r.id;
      }
      await rebuildKeys(tx, 'all');
      const memberOf = async (id: string) =>
        (
          await tx
            .select({ m: schema.identities.memberId })
            .from(schema.identities)
            .where(eq(schema.identities.id, id))
        )[0]?.m ?? '';
      const ada = await memberOf(ids['a:ada'] as string);
      const n = await memberOf(ids['a:n1'] as string);
      const quoting = {
        evidence: [`name "${NAME}" equal on both`],
        gate: [`handle restates "${NAME}"`],
        signals: [{ signal: 'name', weight: 3, evidence: [NAME] }],
      };
      const make = async (x: string, y: string, evidence: Record<string, unknown>) =>
        (
          await link(tx, ids[x] as string, ids[y] as string, {
            confidence: 1,
            method: 'manual',
            evidence,
            createdBy: { type: 'user', id: 'operator' },
          })
        ).linkId as string;
      // Neither end is the person's account; the evidence names their member.
      windowLink = await make('a:q1', 'a:n1', {
        ...quoting,
        members: [ada, n],
        reason: `${NAME} asked us to merge these`,
      });
      // The twin of the person's account, on a live member with t2.
      twinLink = await make('b:ada', 'b:t2', { ...quoting, reason: `${NAME}'s second login` });
      bystanderLink = await make('a:x1', 'a:x2', {
        ...quoting,
        evidence: ['name "Person x1" equal on both'],
        signals: [],
        gate: [],
        reason: 'same person',
      });
      return ada;
    });
    await redactMember(t.db, ws, { memberId, reason: 'erasure request' });
  });
  afterAll(async () => {
    await t?.close();
  });

  const evidenceOf = (id: string) =>
    t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .select({ evidence: schema.links.evidence })
        .from(schema.links)
        .where(eq(schema.links.id, id));
      return row?.evidence as Record<string, unknown>;
    });

  it('clears a manual link attributed through the member it merged', async () => {
    const evidence = await evidenceOf(windowLink);
    expect(JSON.stringify(evidence)).not.toContain('Lovelace');
    expect(evidence).toMatchObject({ evidence: [], gate: [], reason: null });
    expect(evidence.members).toHaveLength(2);
  });

  it('clears a link on the person’s twin', async () => {
    const evidence = await evidenceOf(twinLink);
    expect(JSON.stringify(evidence)).not.toContain('Lovelace');
    expect(evidence).toMatchObject({ evidence: [], gate: [], reason: null });
  });

  it('leaves a bystanders’ link as it was', async () => {
    expect(await evidenceOf(bystanderLink)).toMatchObject({
      evidence: ['name "Person x1" equal on both'],
      reason: 'same person',
    });
  });
});
