import { schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { classifyError } from '../src/errors.js';
import { refreshSegment } from '../src/segment-membership.js';
import { createSegment } from '../src/segments.js';
import { setWorkspaceSettings } from '../src/team.js';
import { getWorkspaceSettings } from '../src/team-state.js';
import { listAudit } from '../src/unmerge.js';

describe.skipIf(databaseUrl() === null)('workspace settings invalidate segments', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('returns cap defaults with billing off and shows setting snapshots through audit reads', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      expect(await getWorkspaceSettings(tx)).toMatchObject({
        usageCapEvents: null,
        usageAlertFraction: 0.8,
      });
      await expect(setWorkspaceSettings(tx, { usageCapEvents: 10000 })).rejects.toThrow(
        'billing is off on this instance',
      );
      await setWorkspaceSettings(tx, { replySlaHours: 7, judgmentEnabled: false });
      const rows = (await listAudit(tx)).events;
      expect(rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            action: 'settings.reply_sla_updated',
            before: { replySlaHours: 4 },
            after: { replySlaHours: 7 },
          }),
          expect.objectContaining({
            action: 'settings.judgment',
            before: { enabled: true },
            after: { enabled: false },
          }),
        ]),
      );
    });
  });

  it('marks team filters pending when domains change, and preserves a settled timestamp on no-op saves', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const run = await seedIngestRun(tx, connection);
      const identity = await seedIdentity(tx, connection);
      await tx.insert(schema.observations).values({
        identityId: identity.id,
        ingestRunId: run,
        field: 'email',
        value: 'staff@ours.example',
        valueNorm: 'staff@ours.example',
        verified: true,
        observedAt: new Date(),
      });
      const segment = await createSegment(tx, {
        name: 'Community',
        definition: { filter: { field: 'contact.is_team', op: 'is', value: false } },
      });
      const evaluatedAt = async () =>
        (
          await tx.execute<{ evaluated_at: Date | null }>(sql`
            select evaluated_at from segments where id = ${segment.id}::uuid
          `)
        ).rows[0]?.evaluated_at;
      expect(await evaluatedAt()).not.toBeNull();
      await setWorkspaceSettings(tx, { teamDomains: ['ours.example'] });
      expect(await evaluatedAt()).toBeNull();
      expect((await refreshSegment(tx, segment.id)).memberCount).toBe(0);
      const settled = await evaluatedAt();
      await setWorkspaceSettings(tx, { teamDomains: ['@OURS.EXAMPLE'] });
      expect(await evaluatedAt()).toEqual(settled);
      await setWorkspaceSettings(tx, { teamDomains: [] });
      expect(await evaluatedAt()).toBeNull();
      expect((await refreshSegment(tx, segment.id)).memberCount).toBe(1);
    });
  });

  it('invalidates needs-reply membership when the response SLA changes', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const identity = await seedIdentity(tx, connection);
      await tx.insert(schema.activityEvents).values({
        connectionId: connection,
        identityId: identity.id,
        externalId: 'question',
        type: 'issue',
        occurredAt: new Date(Date.now() - 6 * 3_600_000),
        ref: 'issue:1',
        threadRef: 'issue:1',
      });
      const segment = await createSegment(tx, {
        name: 'Waiting for a reply',
        definition: {
          filter: { field: 'activity.count', op: 'gte', value: 1, where: { needs_reply: true } },
        },
      });
      expect((await refreshSegment(tx, segment.id)).memberCount).toBe(1);
      await setWorkspaceSettings(tx, { replySlaHours: 12 });
      const state = await tx.execute<{ evaluated_at: Date | null }>(sql`
        select evaluated_at from segments where id = ${segment.id}::uuid
      `);
      expect(state.rows[0]?.evaluated_at).toBeNull();
      expect((await refreshSegment(tx, segment.id)).memberCount).toBe(0);
    });
  });

  it('distinguishes billing state conflicts from invalid reply windows', async () => {
    /*
     * Billing being off is an instance-state conflict; an invalid reply window
     * is a usage error. A bare TypeError would classify as INTERNAL / 500.
     */
    const ws = await seedWorkspace(t.system);
    const refusal = (input: Parameters<typeof setWorkspaceSettings>[1]) =>
      t.db
        .tenant(ws, (tx) => setWorkspaceSettings(tx, input))
        .then(
          () => undefined,
          (err: unknown) => err,
        );
    expect(classifyError(await refusal({ usageCapEvents: 1000 }))).toMatchObject({
      code: 'CONFLICT',
      message: 'Usage limits cannot be changed because billing is off on this instance.',
    });
    expect(classifyError(await refusal({ replySlaHours: 0 })).code).toBe('USAGE');
    expect(classifyError(await refusal({ replySlaHours: 1.5 })).code).toBe('USAGE');
    // A year is the longest allowed window.
    expect(classifyError(await refusal({ replySlaHours: 8761 })).code).toBe('USAGE');
    expect(await refusal({ replySlaHours: 8760 })).toBeUndefined();
  });

  it('audits a change to the team domains or the reply window, naming who made it', async () => {
    /*
     * `workspace_settings` is a decision table, and `restore --decisions`
     * refuses only a database with an audit row or event newer than its
     * archive. These settings must leave a record so restore can detect a
     * change to who counts as team. A no-op save writes nothing.
     */
    const ws = await seedWorkspace(t.system);
    const actor = { type: 'user' as const, id: 'person-1' };
    await t.db.tenant(ws, async (tx) => {
      await setWorkspaceSettings(tx, { teamDomains: ['ours.example'], actor });
      await setWorkspaceSettings(tx, { teamDomains: ['@OURS.EXAMPLE'], actor });
      await setWorkspaceSettings(tx, { replySlaHours: 9, actor });
      await setWorkspaceSettings(tx, { replySlaHours: 9, actor });
      const rows = (await tx.select().from(schema.auditEvents))
        .filter((r) => r.action.startsWith('settings.'))
        .map((r) => ({
          action: r.action,
          actorId: r.actorId,
          before: r.before,
          after: r.after,
        }))
        .sort((a, b) =>
          `${a.action}${JSON.stringify(a.after)}`.localeCompare(
            `${b.action}${JSON.stringify(b.after)}`,
          ),
        );
      expect(rows).toEqual([
        {
          action: 'settings.reply_sla_updated',
          actorId: 'person-1',
          before: { replySlaHours: 4 },
          after: { replySlaHours: 9 },
        },
        {
          action: 'settings.team_updated',
          actorId: 'person-1',
          before: { teamDomains: [] },
          after: { teamDomains: ['ours.example'] },
        },
      ]);
    });
  });

  /**
   * Without an actor, these rows must say `system`, like `auditDecision`:
   * `user` with no id would name a person nobody can identify.
   */
  it('names the system on a settings audit row when no actor is passed', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      await setWorkspaceSettings(tx, { teamDomains: ['ours.example'] });
      await setWorkspaceSettings(tx, { replySlaHours: 9 });
      await setWorkspaceSettings(tx, { eventsIncludePersonalData: true });
      const rows = (await tx.select().from(schema.auditEvents))
        .filter((r) => r.action.startsWith('settings.'))
        .map((r) => ({ action: r.action, actorType: r.actorType, actorId: r.actorId }))
        .sort((a, b) => a.action.localeCompare(b.action));
      expect(rows).toEqual([
        { action: 'settings.events_include_personal_data', actorType: 'system', actorId: null },
        { action: 'settings.reply_sla_updated', actorType: 'system', actorId: null },
        { action: 'settings.team_updated', actorType: 'system', actorId: null },
      ]);
    });
  });
});
