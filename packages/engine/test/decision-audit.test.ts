/**
 * Configuration decisions record an audit row naming who made them.
 * `restore --decisions` applies an archive only to a database with no audit
 * row or event newer than it. A decision written with neither would be
 * invisible to that check: restoring stale team domains would change who
 * counts as team and who may be messaged. A person's change must name them,
 * not `system`.
 */
import type { Actor } from '@ocmgr/core';
import { createApiKey, revokeApiKey, schema } from '@ocmgr/db';
import { desc } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  createSegment,
  createTag,
  setCustomField,
  setWorkspaceSettings,
  tagOrganisation,
  untagOrganisation,
  updateSegment,
  updateTag,
} from '../src/index.js';

describe.skipIf(databaseUrl() === null)('configuration decisions are audited', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  const person: Actor = { type: 'user', id: 'ada@example.com' };
  const trail = (ws: string) =>
    t.db.tenant(ws, (tx) =>
      tx.select().from(schema.auditEvents).orderBy(desc(schema.auditEvents.createdAt)),
    );

  it('records team domains and the reply SLA when they change, and not when they do not', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, (tx) =>
      setWorkspaceSettings(tx, { teamDomains: ['acme.com'], replySlaHours: 24, actor: person }),
    );
    await t.db.tenant(ws, (tx) =>
      setWorkspaceSettings(tx, { teamDomains: ['acme.com', 'agency.io'], actor: person }),
    );
    // The same list again is not a decision.
    await t.db.tenant(ws, (tx) =>
      setWorkspaceSettings(tx, { teamDomains: ['agency.io', 'acme.com'], actor: person }),
    );
    const rows = (await trail(ws)).filter((r) => r.action === 'settings.team_updated');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      actorType: 'user',
      actorId: 'ada@example.com',
      subjects: { settings: ['team_domains'] },
      before: { teamDomains: ['acme.com'] },
      after: { teamDomains: ['acme.com', 'agency.io'] },
    });
    expect(rows[1]?.subjects).toEqual({ settings: ['team_domains', 'reply_sla_hours'] });
  });

  it('records custom field definitions and single organisation tags, naming the person', async () => {
    const ws = await seedWorkspace(t.system);
    const member = await t.db.tenant(
      ws,
      async (tx) => (await seedIdentity(tx, await seedConnection(tx))).memberId,
    );
    const org = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .insert(schema.organisations)
        .values({ key: 'domain:acme.io', kind: 'email_domain', name: 'Acme', domain: 'acme.io' })
        .returning();
      return row?.id as string;
    });
    await t.db.tenant(ws, async (tx) => {
      await setCustomField(tx, { memberId: member, field: 'plan', value: 'pro', actor: person });
      await tagOrganisation(tx, { organisation: org, tag: 'customer', actor: person });
      await untagOrganisation(tx, { organisation: org, tag: 'customer', actor: person });
    });
    const rows = await trail(ws);
    for (const action of ['custom_field.created', 'organisation.tagged', 'organisation.untagged'])
      expect(
        rows.find((r) => r.action === action),
        action,
      ).toMatchObject({
        actorType: 'user',
        actorId: 'ada@example.com',
      });
  });

  it('names the caller on updates, deletions and revocations rather than system', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      await createTag(tx, { name: 'champion', actor: person });
      await updateTag(tx, { tag: 'champion', description: 'Our best', actor: person });
      const segment = await createSegment(tx, { name: 'Champions', actor: person });
      await updateSegment(tx, { segment: segment.id, description: 'Top', actor: person });
      const key = await createApiKey(tx, {
        name: 'k',
        scopes: ['read'],
        createdBy: { type: 'user', id: 'ada@example.com' },
      });
      await revokeApiKey(tx, key.id, new Date(), person);
    });
    const rows = await trail(ws);
    for (const action of ['tag.updated', 'segment.updated', 'api_key.revoked'])
      expect(
        rows.find((r) => r.action === action),
        action,
      ).toMatchObject({
        actorType: 'user',
        actorId: 'ada@example.com',
      });
    expect(rows.filter((r) => r.actorType === 'system').map((r) => r.action)).toEqual([]);
  });
});
