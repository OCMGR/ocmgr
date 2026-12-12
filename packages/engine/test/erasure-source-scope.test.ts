import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  databaseUrl,
  freshDatabase,
  memberOf,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { runBackfill } from '../src/backfill.js';
import { ingest } from '../src/ingest.js';
import { rebuildKeys, refreshKeyCounts } from '../src/keys.js';
import { matchIdentities } from '../src/match.js';
import { redactMember } from '../src/redact.js';

describe.skipIf(databaseUrl() === null)('connector id scope tombstones', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());

  it('drops a global GitHub id on another connection, advances its cursor, and isolates source kinds and workspaces', async () => {
    const ws = await seedWorkspace(t.system);
    const fixture = await t.db.tenant(ws, async (tx) => {
      const original = await seedConnection(tx, 'github');
      const erased = await seedIdentity(tx, original, { externalId: '123456' });
      return {
        erased,
        github: await seedConnection(tx, 'github'),
        discourse: await seedConnection(tx, 'discourse'),
      };
    });
    await redactMember(t.db, ws, { memberId: fixture.erased.memberId, reason: 'scope test' });
    const auditBefore = await t.db.tenant(ws, (tx) => tx.select().from(schema.auditEvents));
    const connector: Connector = {
      name: 'github',
      source: 'github',
      setup: { inputs: [], humanSteps: [], verify: { description: 'fixture' } },
      configSchema: z.looseObject({}),
      cursorSchema: z.unknown(),
      verify: async () => ({ ok: true, message: 'fixture', details: {} }),
      discover: async () => ({}),
      backfill: async (ctx) => ({
        fragments: [
          {
            source: 'github',
            connectionId: ctx.connectionId,
            ingestRunId: ctx.ingestRunId,
            externalId: '123456',
            field: 'name',
            value: 'Refused name',
            verified: false,
            observedAt: new Date().toISOString(),
          },
        ],
        activities: [],
        nextCursor: { page: 2 },
        stats: {},
      }),
    };
    const report = await runBackfill(t.db, ws, fixture.github, connector, {}, { pages: 1 });
    expect(report).toMatchObject({ erasedDropped: 1, identitiesCreated: 0, observations: 0 });
    await t.db.tenant(ws, async (tx) => {
      expect(
        await tx
          .select()
          .from(schema.identities)
          .where(eq(schema.identities.connectionId, fixture.github)),
      ).toEqual([]);
      expect(
        (
          await tx
            .select()
            .from(schema.connections)
            .where(eq(schema.connections.id, fixture.github))
        )[0]?.backfillCursor,
      ).toEqual({ page: 2 });
      expect(
        (
          await tx
            .select()
            .from(schema.ingestRuns)
            .where(eq(schema.ingestRuns.id, report.ingestRunId as string))
        )[0]?.counts,
      ).toMatchObject({ erasedDropped: 1 });
      expect(await tx.select().from(schema.auditEvents)).toEqual(auditBefore);
    });
    async function accept(workspace: string, connectionId: string, source: 'github' | 'discourse') {
      return t.db.tenant(workspace, async (tx) => {
        const ingestRunId = await seedIngestRun(tx, connectionId);
        const result = await ingest(tx, {
          connectionId,
          ingestRunId,
          activities: [],
          fragments: [
            {
              source,
              connectionId,
              ingestRunId,
              externalId: '123456',
              field: 'name',
              value: 'Live person',
              verified: false,
              observedAt: new Date().toISOString(),
            },
          ],
        });
        expect(result).toMatchObject({ erasedDropped: 0, identitiesCreated: 1, observations: 1 });
        await rebuildKeys(tx, result.createdIdentityIds);
        await matchIdentities(tx, 'all');
        const [identity] = await tx
          .select()
          .from(schema.identities)
          .where(eq(schema.identities.id, result.createdIdentityIds[0] as string));
        expect(identity?.memberId).not.toBe(fixture.erased.memberId);
      });
    }
    await accept(ws, fixture.discourse, 'discourse');
    const otherWs = await seedWorkspace(t.system);
    const otherGithub = await t.db.tenant(otherWs, (tx) => seedConnection(tx, 'github'));
    await accept(otherWs, otherGithub, 'github');
  });

  it('matches forum B user 42 to a live GitHub account after forum A user 42 is erased', async () => {
    const ws = await seedWorkspace(t.system);
    const setup = await t.db.tenant(ws, async (tx) => {
      const a = await seedConnection(tx, 'discourse');
      const b = await seedConnection(tx, 'discourse');
      const github = await seedConnection(tx, 'github');
      const run = await seedIngestRun(tx, a);
      const first = await ingest(tx, {
        connectionId: a,
        ingestRunId: run,
        activities: [],
        fragments: [
          {
            source: 'discourse',
            connectionId: a,
            ingestRunId: run,
            externalId: '42',
            field: 'name',
            value: 'Erased forum person',
            verified: false,
            observedAt: new Date().toISOString(),
          },
        ],
      });
      return { b, github, erased: await memberOf(tx, first.createdIdentityIds[0] as string) };
    });
    await redactMember(t.db, ws, { memberId: setup.erased, reason: 'forum A erasure' });
    await t.db.tenant(ws, async (tx) => {
      const ids: string[] = [];
      for (const [source, connectionId, externalId, field] of [
        ['discourse', setup.b, '42', 'xref'],
        ['github', setup.github, '12345', 'profile_url'],
      ] as const) {
        const ingestRunId = await seedIngestRun(tx, connectionId);
        const result = await ingest(tx, {
          connectionId,
          ingestRunId,
          activities: [],
          fragments: [
            {
              source,
              connectionId,
              ingestRunId,
              externalId,
              field,
              value:
                field === 'xref'
                  ? 'github:live-forum-person'
                  : 'https://github.com/live-forum-person',
              // A proven fixture link isolates the source-scope boundary.
              verified: field === 'xref',
              observedAt: new Date().toISOString(),
            },
          ],
        });
        expect(result).toMatchObject({ erasedDropped: 0, identitiesCreated: 1 });
        ids.push(...result.createdIdentityIds);
      }
      expect(await memberOf(tx, ids[0] as string)).not.toBe(setup.erased);
      expect(await memberOf(tx, ids[0] as string)).not.toBe(await memberOf(tx, ids[1] as string));
      await rebuildKeys(tx, ids);
      await refreshKeyCounts(tx);
      const matched = await matchIdentities(tx, 'all');
      expect(matched.links.total).toBe(1);
      expect(await memberOf(tx, ids[0] as string)).toBe(await memberOf(tx, ids[1] as string));
      expect(await memberOf(tx, ids[0] as string)).not.toBe(setup.erased);
    });
  });

  it('carries an instance tombstone to a second connection reading the same forum', async () => {
    const ws = await seedWorkspace(t.system);
    const setup = await t.db.tenant(ws, async (tx) => {
      const configured = async (baseUrl: string) => {
        const id = await seedConnection(tx, 'discourse');
        await tx
          .update(schema.connections)
          .set({ config: { connector: 'discourse', baseUrl } })
          .where(eq(schema.connections.id, id));
        return id;
      };
      const a = await configured('https://forum.example');
      // The same forum, spelled differently; and a different forum.
      const again = await configured('https://Forum.example/');
      // Scheme, `www.`, a default port and whitespace are spelling too.
      const respelled = [
        await configured('http://www.forum.example:80/'),
        await configured(' https://FORUM.example:443\t'),
      ];
      const other = await configured('https://other.example');
      const run = await seedIngestRun(tx, a);
      const first = await ingest(tx, {
        connectionId: a,
        ingestRunId: run,
        activities: [],
        fragments: [
          {
            source: 'discourse',
            connectionId: a,
            ingestRunId: run,
            externalId: '42',
            field: 'name',
            value: 'Erased forum person',
            verified: false,
            observedAt: new Date().toISOString(),
          },
        ],
      });
      return {
        again,
        respelled,
        other,
        erased: await memberOf(tx, first.createdIdentityIds[0] as string),
      };
    });
    await redactMember(t.db, ws, { memberId: setup.erased, reason: 'forum erasure' });
    await t.db.tenant(ws, async (tx) => {
      const push = async (connectionId: string) => {
        const ingestRunId = await seedIngestRun(tx, connectionId);
        return ingest(tx, {
          connectionId,
          ingestRunId,
          activities: [],
          fragments: [
            {
              source: 'discourse',
              connectionId,
              ingestRunId,
              externalId: '42',
              field: 'name',
              value: 'Back through a new connection',
              verified: false,
              observedAt: new Date().toISOString(),
            },
          ],
        });
      };
      // Forum A's erased user 42 does not return as somebody new.
      expect(await push(setup.again)).toMatchObject({ erasedDropped: 1, identitiesCreated: 0 });
      for (const connection of setup.respelled)
        expect(await push(connection)).toMatchObject({ erasedDropped: 1, identitiesCreated: 0 });
      // Another forum's user 42 is another person.
      expect(await push(setup.other)).toMatchObject({ erasedDropped: 0, identitiesCreated: 1 });
    });
  });

  it('no longer drops a different person on a forum that only the pre-spelling called the same: the legacy match is gone', async () => {
    const ws = await seedWorkspace(t.system);
    const fragment = (connectionId: string, ingestRunId: string) => ({
      source: 'discourse' as const,
      connectionId,
      ingestRunId,
      externalId: '42',
      field: 'name' as const,
      value: 'Forum person',
      verified: false,
      observedAt: new Date().toISOString(),
    });
    const setup = await t.db.tenant(ws, async (tx) => {
      const configured = async (baseUrl: string) => {
        const id = await seedConnection(tx, 'discourse');
        await tx
          .update(schema.connections)
          .set({ config: { connector: 'discourse', baseUrl } })
          .where(eq(schema.connections.id, id));
        return id;
      };
      const a = await configured('https://forum.example/Community');
      // Paths are case-sensitive and queries distinguish forums; lower-casing
      // paths or dropping queries would collapse these distinct sources.
      const legacy = [
        await configured('https://forum.example/community'),
        await configured('https://forum.example/Community?lang=en'),
      ];
      const other = await configured('https://forum.example/other');
      const run = await seedIngestRun(tx, a);
      const first = await ingest(tx, {
        connectionId: a,
        ingestRunId: run,
        activities: [],
        fragments: [fragment(a, run)],
      });
      return { legacy, other, erased: await memberOf(tx, first.createdIdentityIds[0] as string) };
    });
    await redactMember(t.db, ws, { memberId: setup.erased, reason: 'forum erasure' });
    await t.db.tenant(ws, async (tx) => {
      const push = async (connectionId: string) => {
        const ingestRunId = await seedIngestRun(tx, connectionId);
        return ingest(tx, {
          connectionId,
          ingestRunId,
          activities: [],
          fragments: [fragment(connectionId, ingestRunId)],
        });
      };
      // User 42 of another forum is another person, and is ingested.
      for (const connection of setup.legacy)
        expect(await push(connection)).toMatchObject({ erasedDropped: 0, identitiesCreated: 1 });
      expect(await push(setup.other)).toMatchObject({ erasedDropped: 0, identitiesCreated: 1 });
    });
  });

  it('shares Slack tombstones while instance connections keep independent identities', async () => {
    // Both Slack connectors are connections of source kind `slack` and name a
    // person by the same user id (AGENTS.md: one source read twice, pinned to
    // one teamId). A person erased through the API must not return through the ZIP.
    const ws = await seedWorkspace(t.system);
    const pairs = await t.db.tenant(ws, async (tx) => {
      const make = async (
        kind: 'slack' | 'generic' | 'csv' | 'discourse' | 'github',
        externalId: string,
        firstConfig: Record<string, unknown>,
        secondConfig: Record<string, unknown>,
        global = false,
      ) => {
        const first = await seedConnection(tx, kind);
        const second = await seedConnection(tx, kind);
        await tx
          .update(schema.connections)
          .set({ config: firstConfig })
          .where(eq(schema.connections.id, first));
        await tx
          .update(schema.connections)
          .set({ config: secondConfig })
          .where(eq(schema.connections.id, second));
        // Created the way the first connection would create it, so the retained
        // identity carries the connector's own source kind.
        const ingestRunId = await seedIngestRun(tx, first);
        const created = await ingest(tx, {
          connectionId: first,
          ingestRunId,
          activities: [],
          fragments: [
            {
              source: kind,
              connectionId: first,
              ingestRunId,
              externalId,
              field: 'name',
              value: 'Erased person',
              verified: false,
              observedAt: new Date().toISOString(),
            },
          ],
        });
        await rebuildKeys(tx, created.createdIdentityIds);
        const [erased] = await tx
          .select({ id: schema.identities.id, memberId: schema.identities.memberId })
          .from(schema.identities)
          .where(eq(schema.identities.id, created.createdIdentityIds[0] as string));
        if (!erased) throw new Error('fixture identity missing');
        return { kind, externalId, first, second, erased, global };
      };
      return [
        await make('discourse', '42', { baseUrl: 'https://a.test' }, { baseUrl: 'https://b.test' }),
        await make('generic', 'id:101', { connector: 'generic' }, { connector: 'generic' }),
        // One piece:reddit connection per subreddit, and a Reddit username is
        // the same person in every one of them: a global namespace of its own.
        await make(
          'generic',
          'author:erased_redditor',
          { connector: 'piece:reddit', subreddit: 'a' },
          { connector: 'piece:reddit', subreddit: 'b' },
          true,
        ),
        // ...which is not source kind `generic`: a push naming the same column
        // and value is somebody else.
        await make(
          'generic',
          'author:shared_name',
          { connector: 'piece:reddit', subreddit: 'a' },
          { connector: 'generic' },
        ),
        await make(
          'generic',
          'author:pushed_name',
          { connector: 'generic' },
          { connector: 'piece:reddit', subreddit: 'a' },
        ),
        await make('csv', 'id:42', { connector: 'commonroom' }, { connector: 'commonroom' }),
        await make('csv', 'id:42', { connector: 'csv' }, { connector: 'commonroom' }),
        await make(
          'github',
          '123',
          { connector: 'fixture-github' },
          { connector: 'fixture-github' },
        ),
        // The Web API connection, then an export ZIP of the same team.
        await make(
          'slack',
          'U0ERASED1',
          { connector: 'slack', teamId: 'T0TEAM' },
          { connector: 'slack-export', path: '/imports/x.zip', teamId: 'T0TEAM' },
          true,
        ),
        // A legacy row with no stored selector is read by its source kind.
        await make('slack', 'U0ERASED2', { teamId: 'T0TEAM' }, { connector: 'slack-export' }, true),
        await make('github', '777', { connector: 'github' }, {}, true),
        // A piece mapping (HubSpot) and a generic push both write `generic` identities.
        await make('generic', 'id:4471', { connector: 'piece:hubspot' }, { connector: 'generic' }),
        // A CSV external id is whatever column the mapping names.
        await make(
          'csv',
          'email:erased@example.test',
          { mapping: 'commonroom-upload' },
          { mapping: 'commonroom-upload' },
        ),
      ];
    });
    for (const pair of pairs)
      await redactMember(t.db, ws, { memberId: pair.erased.memberId, reason: 'scope test' });
    for (const pair of pairs) {
      await t.db.tenant(ws, async (tx) => {
        const ingestRunId = await seedIngestRun(tx, pair.second);
        const result = await ingest(tx, {
          connectionId: pair.second,
          ingestRunId,
          fragments: [
            {
              source: pair.kind,
              connectionId: pair.second,
              ingestRunId,
              externalId: pair.externalId,
              field: 'name',
              value: 'Refused name',
              verified: false,
              observedAt: new Date().toISOString(),
            },
          ],
          activities: [
            {
              source: pair.kind,
              connectionId: pair.second,
              ingestRunId,
              externalId: `act-${pair.kind}`,
              identityExternalId: pair.externalId,
              type: 'message',
              occurredAt: new Date().toISOString(),
              payload: {},
            },
          ],
        });
        const global = pair.global;
        expect(result, `${pair.kind} ${pair.externalId}`).toMatchObject({
          erasedDropped: global ? 2 : 0,
          identitiesCreated: global ? 0 : 1,
          observations: global ? 0 : 1,
          activityEvents: global ? 0 : 1,
        });
        await rebuildKeys(tx, result.createdIdentityIds);
        await matchIdentities(tx, 'all');
        expect(
          await tx
            .select()
            .from(schema.identities)
            .where(eq(schema.identities.connectionId, pair.second)),
          `${pair.kind} ${pair.externalId}`,
        ).toHaveLength(global ? 0 : 1);
        if (!global) {
          const [identity] = await tx
            .select()
            .from(schema.identities)
            .where(eq(schema.identities.id, result.createdIdentityIds[0] as string));
          expect(identity?.memberId).not.toBe(pair.erased.memberId);
          expect(
            await tx
              .select()
              .from(schema.identityKeys)
              .where(eq(schema.identityKeys.identityId, identity?.id as string)),
          ).not.toEqual([]);
        }
        // Retrying on the original connection is still permanently suppressed.
        const retryRun = await seedIngestRun(tx, pair.first);
        const retry = await ingest(tx, {
          connectionId: pair.first,
          ingestRunId: retryRun,
          activities: [],
          fragments: [
            {
              source: pair.kind,
              connectionId: pair.first,
              ingestRunId: retryRun,
              externalId: pair.externalId,
              field: 'name',
              value: 'Cannot return',
              verified: false,
              observedAt: new Date().toISOString(),
            },
          ],
        });
        expect(retry).toMatchObject({ erasedDropped: 1, identitiesCreated: 0, observations: 0 });
      });
    }
    // The tombstoned identities still hold no blocking keys: nothing can match them.
    await t.db.tenant(ws, async (tx) => {
      const keys = await tx.select().from(schema.identityKeys);
      const erasedIds = new Set(pairs.map((p) => p.erased.id));
      expect(keys.filter((k) => erasedIds.has(k.identityId))).toEqual([]);
    });
  });
});
