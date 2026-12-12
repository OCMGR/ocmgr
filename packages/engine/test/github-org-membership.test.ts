import type { ConnectorContext, Identity } from '@ocmgr/core';
import { blockingKeys, buildProfile, scorePair } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { GitHubClient } from '../../connectors/github/src/client.js';
import { GitHubConfig } from '../../connectors/github/src/config.js';
import { commitAuthorFragments } from '../../connectors/github/src/fragments.js';
import { fetchStream } from '../../connectors/github/src/streams.js';
import { parseGitHubWebhook } from '../../connectors/github/src/webhook.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { findReferences, resolveReferences } from '../src/gateway-resolve.js';
import { ingest } from '../src/ingest.js';
import { rebuildStaleKeys } from '../src/key-version.js';
import { loadIdentities } from '../src/load.js';
import { mergeMembers } from '../src/merge-members.js';
import { recomputeProfiles } from '../src/profiles.js';
import { getMember } from '../src/query.js';
import { redactMember } from '../src/redact.js';
import { loadReviewQueue } from '../src/review-export.js';
import { memberCardOf } from '../src/routing/member-card.js';

const at = '2026-10-10T12:00:00Z';
const outside = { id: 123, login: 'outside-stargazer', type: 'User' };
const member = { id: 456, login: 'actual-member', type: 'User' };
const webhook = (event: 'star' | 'member') => ({
  method: 'POST',
  url: 'https://ocmgr.example/webhooks/github',
  headers: { 'x-github-event': event },
  rawBody: JSON.stringify({
    action: event === 'star' ? 'created' : 'added',
    starred_at: at,
    sender: outside,
    member: outside,
    repository: {
      full_name: 'acme/public',
      name: 'public',
      owner: { login: 'acme' },
      html_url: 'https://github.com/acme/public',
    },
  }),
});

// The real stream parser is the producer: tests do not invent membership evidence.
async function members(ctx: ConnectorContext<GitHubConfig>) {
  const client = {
    request: async () => ({ data: [member], headers: {} }),
  } as unknown as GitHubClient;
  return fetchStream(client, ctx, ctx.config, { repoIndex: 0, stream: 'members', page: 1 }, null);
}

describe.skipIf(databaseUrl() === null)('GitHub organisation membership evidence', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  async function setup() {
    const ws = await seedWorkspace(t.system);
    const ctx = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      await tx
        .update(schema.connections)
        .set({ config: { connector: 'github', org: 'acme' } })
        .where(eq(schema.connections.id, connectionId));
      await tx
        .insert(schema.pieceStore)
        .values({ connectionId, key: 'github:membershipEvidenceOrg', value: 'acme' });
      const ingestRunId = await seedIngestRun(tx, connectionId, 'webhook');
      return {
        connectionId,
        ingestRunId,
        credentials: {},
        webhookVerified: true,
        config: GitHubConfig.parse({ org: 'acme' }),
        now: () => at,
      };
    });
    return { ws, ctx };
  }
  it('restores managed GitHub account claims on upgrade without crediting an unattached author', async () => {
    const { ws, ctx } = await setup();
    const login = 'jane-doe_acme';
    const url = `https://github.com/${login}`;
    const commit = { name: 'Git Author', email: `123+${login}@users.noreply.github.com`, date: at };
    const attached = commitAuthorFragments(ctx, { ...commit, user: { id: 123, login } });
    const unattached = commitAuthorFragments(ctx, { ...commit, user: null });
    if (!attached || !unattached) throw new Error('Missing commit author');
    await t.db.tenant(ws, async (tx) => {
      await ingest(tx, {
        connectionId: ctx.connectionId,
        ingestRunId: ctx.ingestRunId,
        fragments: [...attached.fragments, ...unattached.fragments],
        activities: [],
      });
      const [account] = await tx
        .select()
        .from(schema.identities)
        .where(eq(schema.identities.externalId, '123'));
      if (!account) throw new Error('Missing managed account');
      // Version 10 kept only a mention key for this confirmed login.
      await tx.insert(schema.identityKeys).values({
        identityId: account.id,
        kind: 'url',
        value: `github:${login}`,
        keyVersion: 10,
      });
    });
    await rebuildStaleKeys((fn) => t.db.tenant(ws, fn));
    await t.db.tenant(ws, async (tx) => {
      const identities = await loadIdentities(tx, 'all');
      const account = identities.find((i) => i.externalId === attached.externalId);
      const author = identities.find((i) => i.externalId === unattached.externalId);
      if (!account?.memberId || !author?.memberId) throw new Error('Missing actors');
      expect(author.memberId).not.toBe(account.memberId);
      const keys = await tx
        .select()
        .from(schema.identityKeys)
        .where(eq(schema.identityKeys.identityId, account.id));
      expect(keys.map((k) => k.value)).toEqual(
        expect.arrayContaining(['claim:github-id:123', `claim:github:${login}`]),
      );
      const [observation] = account.observations;
      if (!observation) throw new Error('Missing account observations');
      for (const ref of ['github-id:123', `github:${login}`]) {
        const forum: Identity = {
          id: 'forum',
          connectionId: 'forum',
          sourceKind: 'discourse',
          externalId: '1',
          observations: [
            // A proven fixture claim tests whether the rebuilt account owns this ref.
            {
              ...observation,
              identityId: 'forum',
              field: 'xref',
              value: ref,
              valueNorm: ref,
              verified: true,
            },
          ],
        };
        expect(scorePair(account, forum)).toMatchObject({
          decision: 'auto',
          rule: 'self_verified',
        });
        expect(scorePair(author, forum).decision).not.toBe('auto');
      }
      expect(scorePair(author, account).decision).not.toBe('auto');
      await recomputeProfiles(tx, [account.memberId, author.memberId]);
      expect((await getMember(tx, account.memberId, { fields: ['urls'] })).urls).toContain(url);
      expect((await getMember(tx, author.memberId, { fields: ['urls'] })).urls).not.toContain(url);
    });
  });
  it('repairs old commit claims and replays a historic SHA without creating a provisional member', async () => {
    const { ws, ctx } = await setup();
    const commit = {
      user: null,
      name: 'Example Author',
      email: '123+earlier-login@users.noreply.github.com',
      date: at,
    };
    const parsed = commitAuthorFragments(ctx, commit, 'commit:old');
    if (!parsed) throw new Error('Missing provisional author');
    const page = {
      connectionId: ctx.connectionId,
      ingestRunId: ctx.ingestRunId,
      fragments: parsed.fragments,
      activities: [
        {
          source: 'github' as const,
          connectionId: ctx.connectionId,
          ingestRunId: ctx.ingestRunId,
          externalId: 'commit:old',
          identityExternalId: parsed.externalId,
          type: 'commit',
          occurredAt: at,
          ref: '',
          payload: {},
        },
      ],
    };
    const legacy = await t.db.tenant(ws, async (tx) => {
      const input = {
        ...page,
        fragments: parsed.fragments.flatMap((f) =>
          f.field === 'xref_mention'
            ? [
                { ...f, externalId: '123', field: 'handle' as const, value: 'earlier-login' },
                { ...f, externalId: '123', field: 'xref' as const },
              ]
            : [
                {
                  ...f,
                  externalId: '123',
                },
              ],
        ),
        activities: page.activities.map((a) => ({ ...a, identityExternalId: '123' })),
      };
      await ingest(tx, input);
      const [actor] = await tx.select().from(schema.identities);
      if (!actor) throw new Error('Missing legacy actor');
      await tx.insert(schema.memberProfiles).values({
        memberId: actor.memberId,
        attrs: { handle: 'earlier-login', xref: ['github:earlier-login'] },
      });
      await tx
        .insert(schema.identityKeys)
        .values({ identityId: actor.id, kind: 'url', value: 'claim:github-id:123', keyVersion: 9 });
      return actor;
    });
    await rebuildStaleKeys((fn) => t.db.tenant(ws, fn));
    await t.db.tenant(ws, async (tx) => {
      const view = await getMember(tx, legacy.memberId, { fields: ['profile', 'urls'] });
      expect(view.profile).toEqual({ name: 'Example Author' });
      expect(view.urls).toEqual([]);
      expect(view.handle).toBeUndefined();
      const card = await memberCardOf(tx, legacy.memberId, undefined);
      expect(JSON.stringify(card)).not.toContain('earlier-login');
      await expect(
        resolveReferences(tx, findReferences(`{{datum:${legacy.memberId}.handle.github}}`)),
      ).rejects.toThrow(/unavailable/);
      expect((await tx.select().from(schema.identityKeys)).map((k) => k.value)).not.toContain(
        'claim:github-id:123',
      );
      expect(await ingest(tx, page)).toMatchObject({
        identitiesCreated: 0,
        activityEvents: 0,
        observations: 0,
        touchedIdentityIds: [legacy.id],
      });
      const fresh = {
        ...page,
        // Both commits report the same instant and noreply address, but the
        // name on the old SHA belongs only to its recorded actor.
        fragments: [
          ...page.fragments,
          ...page.fragments.map((f) => ({
            ...f,
            originActivityExternalId: 'commit:new',
            value: f.field === 'name' ? 'New Author' : f.value,
          })),
        ],
        activities: [
          ...page.activities,
          ...page.activities.map((a) => ({ ...a, externalId: 'commit:new' })),
        ],
      };
      expect(await ingest(tx, fresh)).toMatchObject({ identitiesCreated: 1, activityEvents: 1 });
      expect(await ingest(tx, fresh)).toMatchObject({
        identitiesCreated: 0,
        activityEvents: 0,
        observations: 0,
      });
      const actors = await tx.select().from(schema.activityEvents);
      expect(actors.find((a) => a.externalId === 'commit:old')?.identityId).toBe(legacy.id);
      const provisional = actors.find((a) => a.externalId === 'commit:new')?.identityId;
      expect(provisional).toBeDefined();
      if (!provisional) throw new Error('Missing provisional actor');
      expect(provisional).not.toBe(legacy.id);
      const facts = await tx
        .select()
        .from(schema.observations)
        .where(eq(schema.observations.identityId, provisional));
      expect(facts.filter((f) => f.field === 'name').map((f) => f.value)).toEqual(['New Author']);
      const [a, b] = [legacy.id, provisional].sort() as [string, string];
      await tx
        .insert(schema.reviewItems)
        .values({ aIdentityId: a, bIdentityId: b, score: 0.5, logit: 0, breakdown: {} });
      const [review] = (await loadReviewQueue(tx)).items;
      if (!review) throw new Error('Missing review');
      const oldCard = review.a.identityId === legacy.id ? review.a : review.b;
      expect(oldCard.profileRefs).toEqual([]);
      expect(oldCard.handle).toBeUndefined();

      // An independent handle without a matching commit reference can still
      // win on an older account. A real account page can then confirm a login.
      const addFact = async (field: 'handle' | 'profile_url', value: string) => {
        const [fragment] = parsed.fragments;
        if (!fragment) throw new Error('Missing commit fragment');
        await ingest(tx, {
          ...page,
          activities: [],
          fragments: [{ ...fragment, externalId: '123', field, value }],
        });
        await recomputeProfiles(tx, [legacy.memberId]);
        return getMember(tx, legacy.memberId, { fields: ['urls'] });
      };
      expect((await addFact('handle', 'independent-login')).handle).toBe('independent-login');
      expect((await addFact('profile_url', 'https://github.com/earlier-login')).urls).toContain(
        'github:earlier-login',
      );
    });
    await redactMember(t.db, ws, { memberId: legacy.memberId, reason: 'Legacy commit replay' });
    await t.db.tenant(ws, async (tx) => {
      const next = {
        ...page,
        fragments: page.fragments.map((f) => ({ ...f, originActivityExternalId: 'commit:next' })),
        activities: page.activities.map((a) => ({ ...a, externalId: 'commit:next' })),
      };
      expect(await ingest(tx, next)).toMatchObject({ identitiesCreated: 0, activityEvents: 0 });
    });
  });
  it('does not turn public stars or repository collaborators into organisation members', async () => {
    const { ws, ctx } = await setup();
    for (const event of ['star', 'member'] as const) {
      const page = await parseGitHubWebhook(ctx, webhook(event));
      expect(page.fragments.some((f) => f.field === 'github_org')).toBe(false);
      await t.db.tenant(ws, async (tx) => {
        await ingest(tx, {
          connectionId: ctx.connectionId,
          ingestRunId: ctx.ingestRunId,
          fragments: page.fragments,
          activities: page.activities,
        });
        await recomputeProfiles(tx, 'all');
        expect(await tx.select().from(schema.organisations)).toEqual([]);
      });
    }
  });
  it('repairs legacy derived memberships without inventing evidence or deleting source history', async () => {
    const { ws, ctx } = await setup();
    const page = await parseGitHubWebhook(ctx, webhook('star'));
    await t.db.tenant(ws, async (tx) => {
      await ingest(tx, {
        connectionId: ctx.connectionId,
        ingestRunId: ctx.ingestRunId,
        fragments: page.fragments,
        activities: page.activities,
      });
      const [identity] = await tx.select().from(schema.identities);
      const [org] = await tx
        .insert(schema.organisations)
        .values({
          key: 'github:acme',
          kind: 'github_org',
          name: 'acme',
          githubLogin: 'acme',
          memberCount: 1,
        })
        .returning();
      if (!identity || !org) throw new Error('fixture missing');
      await tx
        .insert(schema.organisationMembers)
        .values({ organisationId: org.id, memberId: identity.memberId });
      await recomputeProfiles(tx, 'all');
      expect(await tx.select().from(schema.organisationMembers)).toEqual([]);
      expect(await tx.select().from(schema.organisations)).toEqual([]);
      expect(await tx.select().from(schema.identities)).toHaveLength(1);
      expect(await tx.select().from(schema.activityEvents)).toHaveLength(1);
      expect(
        (await tx.select().from(schema.outboundEvents)).some(
          (e) => e.topic === 'organisation.dissolved',
        ),
      ).toBe(true);
    });
  });
  it('recollects actual membership, retains it through merge and removes it on erasure', async () => {
    const { ws, ctx } = await setup();
    const page = await members(ctx);
    const evidence = page.fragments.filter((f) => f.field === 'github_org');
    expect(evidence).toHaveLength(1);
    expect(evidence[0]).toMatchObject({ externalId: '456', value: 'acme', verified: true });
    const outsider = await parseGitHubWebhook(ctx, webhook('star'));
    const survivor = await t.db.tenant(ws, async (tx) => {
      for (const result of [page, page, outsider])
        await ingest(tx, {
          connectionId: ctx.connectionId,
          ingestRunId: ctx.ingestRunId,
          fragments: result.fragments,
          activities: result.activities,
        });
      await recomputeProfiles(tx, 'all');
      const [org] = await tx.select().from(schema.organisations);
      expect(org?.memberCount).toBe(1);
      const profiles = await tx.select().from(schema.memberProfiles);
      expect(profiles.every((p) => !('github_org' in p.attrs))).toBe(true);
      const identities = await tx.select().from(schema.identities);
      const a = identities.find((i) => i.externalId === '456');
      const b = identities.find((i) => i.externalId === '123');
      if (!a || !b) throw new Error('identities missing');
      const merged = await mergeMembers(tx, {
        memberId: a.memberId,
        otherMemberId: b.memberId,
        reason: 'same person',
      });
      expect((await tx.select().from(schema.organisations))[0]?.memberCount).toBe(1);
      return merged.memberId;
    });
    await redactMember(t.db, ws, { memberId: survivor, reason: 'erasure' });
    await t.db.tenant(ws, async (tx) => {
      await recomputeProfiles(tx, 'all');
      expect(await tx.select().from(schema.organisations)).toEqual([]);
      const observed = await tx
        .select()
        .from(schema.observations)
        .where(eq(schema.observations.field, 'github_org'));
      expect(observed.length).toBeGreaterThan(0);
      expect(observed.every((o) => o.value === null && o.redactedAt !== null)).toBe(true);
    });
  });
});

it('keeps membership evidence out of blocking, scoring and the golden profile', () => {
  const base: Identity = {
    id: 'a',
    connectionId: 'c',
    sourceKind: 'github',
    externalId: '1',
    observations: [],
  };
  const other: Identity = {
    ...base,
    id: 'b',
    externalId: 'forum-user',
    sourceKind: 'discourse',
    observations: [
      {
        identityId: 'b',
        ingestRunId: 'r',
        field: 'xref',
        value: 'github-id:1',
        valueNorm: 'github-id:1',
        verified: false,
        observedAt: at,
      },
    ],
  };
  const withMembership: Identity = {
    ...base,
    observations: [
      {
        identityId: 'a',
        ingestRunId: 'r',
        valueNorm: 'acme',
        field: 'github_org',
        value: 'acme',
        verified: true,
        observedAt: at,
      },
    ],
  };
  expect(blockingKeys(withMembership)).toEqual(blockingKeys(base));
  expect(scorePair(withMembership, other)).toEqual(scorePair(base, other));
  expect(scorePair(withMembership, other).decision).toBe('ignore');
  expect(buildProfile({ memberId: 'm', identities: [withMembership] }).attrs).toEqual({});
});
