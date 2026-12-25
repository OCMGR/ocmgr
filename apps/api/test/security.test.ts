/**
 * The adversarial suite: what a caller who is *trying* gets.
 *
 * Everything else in `test/` asks whether the API works. This asks whether it
 * breaks, and it is organised around the four things that would actually hurt
 * somebody: reading another workspace's data, making one request cost the
 * process an unbounded amount, turning a query parameter into SQL, and learning
 * something from an error that the response was not meant to say.
 *
 * The cross-workspace block is the one that matters most. RLS is the mechanism
 * and `packages/db/test/isolation.test.ts` proves the mechanism; this proves the
 * *surface* — that every route really does run inside `db.tenant(workspaceId)`
 * with the workspace the presented key names, on all three of `/v1`,
 * `/community/v1` and `/api/v2`. A route that reached the database any other way
 * would pass every other test in this directory.
 */
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLIENT_IP_HEADER } from '@ocmgr/auth';
import { type ApiScope, createApiKey, link, schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { linkMeta, seedWorkspace } from '../../../packages/db/test/harness.js';
import { withClientIp } from '../src/auth-mount.js';
import { DEFAULT_MAX_BODY_BYTES } from '../src/body.js';
import { MAX_COMPAT_CONNECTIONS } from '../src/compat/connection.js';
import { MAX_TAGS } from '../src/compat/schemas.js';
import { rateLimitHeaders } from '../src/rate-limit.js';
import { MAX_CURSOR_OFFSET } from '../src/v2/router.js';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

describe('the Retry-After header', () => {
  it('is delta-seconds, which is what RFC 9110 lets it be', () => {
    const headers = rateLimitHeaders({
      allowed: false,
      limit: 600,
      remaining: 0,
      intervalResetSeconds: 60,
      waitMs: 2_400,
      resetAt: 1_800_000_000,
    });
    // Not an ISO-8601 string: a client parsing this strictly reads an
    // unparseable value as "no delay" and hammers straight back.
    expect(headers['Retry-After']).toBe('3');
    expect(headers['X-RateLimit-Reset']).toBe('1800000000');
  });

  it('never says zero, because zero reads as "go now" on a refused request', () => {
    const headers = rateLimitHeaders({
      allowed: false,
      limit: 600,
      remaining: 0,
      intervalResetSeconds: 60,
      waitMs: 10,
      resetAt: 1_800_000_000,
    });
    expect(headers['Retry-After']).toBe('1');
  });

  it('is absent while requests are still allowed', () => {
    const headers = rateLimitHeaders({
      allowed: true,
      limit: 600,
      remaining: 599,
      intervalResetSeconds: 60,
      waitMs: 0,
      resetAt: 1_800_000_000,
    });
    expect(headers['Retry-After']).toBeUndefined();
    expect(headers['X-RateLimit-Remaining']).toBe('599');
  });
});

// ---------------------------------------------------------------------------
// One key, one workspace
// ---------------------------------------------------------------------------

interface Neighbour {
  workspaceId: string;
  token: string;
  memberId: string;
  identityIds: string[];
  reviewItemId: string;
  segmentId: string;
  tagId: string;
  customFieldId: string;
  activityId: string;
  /** B's two identities, merged — the link A must not be able to undo. */
  linkId: string;
  connectionId: string;
}

/**
 * The one header this process writes and no caller may (ADR 0024).
 *
 * Better Auth resolves the address for its own per-path rate limiting from
 * `x-ocmgr-client-ip` and from nothing else, on the understanding that
 * `apps/api` is the only thing that ever sets it. That understanding is only
 * true if *every* path into the library rewrites it. Passing the caller's own
 * `Request` through the discovery routes would let a caller name its own
 * bucket by setting the header.
 */
describe('the internal client-ip header', () => {
  it('is replaced by what the edge resolved, whatever the caller sent', () => {
    const sent = new Request('https://example.test/auth/sign-in/magic-link', {
      method: 'POST',
      headers: { [CLIENT_IP_HEADER]: '10.9.9.9', 'x-forwarded-for': '10.9.9.9' },
    });
    expect(withClientIp(sent, '203.0.113.9').headers.get(CLIENT_IP_HEADER)).toBe('203.0.113.9');
  });

  /**
   * And *deleted* when the deployment cannot honestly name a client, rather
   * than left as an empty string: Better Auth reads an empty value as no value
   * and falls through to its own default header, which is the spoofable one.
   */
  it('is deleted outright when no client resolved', () => {
    const sent = new Request('https://example.test/.well-known/oauth-authorization-server', {
      headers: { [CLIENT_IP_HEADER]: '10.9.9.9' },
    });
    expect(withClientIp(sent, null).headers.has(CLIENT_IP_HEADER)).toBe(false);
  });

  /**
   * The structural half: anything that hands Better Auth a `Request` built
   * from the caller's own has to launder it on the way. A new route that
   * forgets would allow spoofing and pass every behavioural test here.
   */
  it('is laundered on every path that hands Better Auth a caller’s request', () => {
    const src = join(import.meta.dirname, '..', 'src');
    const offenders: string[] = [];
    // Every file, not only the top level: `v1/`, `v2/` and `compat/` are
    // routers like any other, and a scan that stopped at `src/*.ts` would say
    // nothing about the next route added under one of them.
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) return walk(path);
        return entry.name.endsWith('.ts') ? [path] : [];
      });
    const files = walk(src);
    expect(files.length, 'the walk found nothing, so it proves nothing').toBeGreaterThan(10);
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      for (const match of text.matchAll(/\bauth\.(?:handler|oauth\.\w+)\(([^)]*)\)/g)) {
        const call = match[1] ?? '';
        if (call.includes('c.req.raw') && !call.includes('withClientIp')) {
          offenders.push(
            `${file.slice(src.length + 1)}: auth call passes ${call.trim()} unlaundered`,
          );
        }
      }
    }
    expect(offenders, 'wrap the request in withClientIp(c.req.raw, clientIp(c))').toEqual([]);
  });
});

describe.skipIf(databaseUrl() === null)('a key from one workspace cannot reach another', () => {
  let h: ApiHarness;
  /** Everything below is created in B and then asked for with A's key. */
  let b: Neighbour;

  beforeAll(async () => {
    h = await apiHarness();
    const workspaceId = await seedWorkspace(h.t.system, `neighbour-${Date.now()}`);
    const key = await h.t.db.tenant(workspaceId, (tx) =>
      createApiKey(tx, {
        name: 'neighbour',
        scopes: ['read', 'write', 'admin'] as ApiScope[],
        createdBy: { type: 'user' },
      }),
    );
    const token = key.token;

    // Three users: two will be linked, while the third keeps a real pending
    // review pair. Linking a pair closes its open review item.
    const first = (await h.json('/community/v1/source/9/user', {
      ...post({
        id: 'b-1',
        fullName: 'Neighbour One',
        email: 'neighbour@example.com',
        tags: [{ type: 'name', name: 'b-tag' }],
        customFields: [{ id: 7777, value: { type: 'string', value: 'b-value' } }],
      }),
      token,
    })) as { memberId: string; identityId: string };
    const second = (await h.json('/community/v1/source/9/user', {
      ...post({ id: 'b-2', fullName: 'Neighbour Two', username: 'neighbour2' }),
      token,
    })) as { identityId: string };
    const third = (await h.json('/community/v1/source/9/user', {
      ...post({ id: 'b-3', fullName: 'Neighbour Three', username: 'neighbour3' }),
      token,
    })) as { identityId: string };

    await h.request('/community/v1/source/9/activity', {
      ...post({
        id: 'b-act',
        activityType: 'created_post',
        user: { id: 'b-1' },
        url: 'https://example.com/b',
      }),
      token,
    });

    const segment = (await h.json('/v1/segments', {
      ...post({ name: 'B only' }),
      token,
    })) as { id: string };

    // `review_items_pair_ordered`: the pair is stored in one canonical order, so
    // the same two identities cannot be queued twice under two spellings.
    const [aId, bId] = [first.identityId, third.identityId].sort();
    const [reviewItem, tag, field, activity] = await h.t.db.tenant(workspaceId, async (tx) => {
      const [item] = await tx
        .insert(schema.reviewItems)
        .values({
          aIdentityId: aId as string,
          bIdentityId: bId as string,
          score: 0.9,
          logit: 2,
          // The shape the matcher writes: `loadReviewQueue` reads `signals` off
          // it without checking, so a bare `{}` here would be testing the
          // engine's tolerance for rows nothing produces rather than isolation.
          breakdown: { tier: 'probabilistic', signals: [], anchors: [], prior: 0, logit: 2 },
          evidence: [],
        })
        .returning({ id: schema.reviewItems.id });
      const [t] = await tx.select().from(schema.tags).limit(1);
      const [f] = await tx.select().from(schema.customFields).limit(1);
      const [a] = await tx.select().from(schema.activityEvents).limit(1);
      return [item?.id, t?.id, f?.id, a?.id];
    });

    // B's two accounts, merged, so there is a real link for A to fail to undo.
    const [linkId, connectionId] = await h.t.db.tenant(workspaceId, async (tx) => {
      const merged = await link(tx, first.identityId, second.identityId, linkMeta());
      const [conn] = await tx.select().from(schema.connections).limit(1);
      return [merged.linkId, conn?.id as string];
    });

    b = {
      workspaceId,
      token,
      memberId: first.memberId,
      identityIds: [first.identityId, second.identityId],
      reviewItemId: reviewItem as string,
      segmentId: segment.id,
      tagId: tag as string,
      customFieldId: field as string,
      activityId: activity as string,
      linkId,
      connectionId,
    };
    // Every id the tests below reach for really exists — otherwise "A cannot
    // see it" would pass because there was nothing to see.
    for (const [what, id] of Object.entries(b)) {
      expect(id, what).toBeTruthy();
    }
  });

  afterAll(async () => {
    await h?.close();
  });

  it("B's own key can read all of it, so the tests below are testing isolation", async () => {
    const withB = { token: b.token };
    expect((await h.request(`/v1/members/${b.memberId}`, withB)).status).toBe(200);
    expect((await h.request(`/v1/segments/${b.segmentId}`, withB)).status).toBe(200);
    expect((await h.request(`/api/v2/contacts/c_${b.memberId}`, withB)).status).toBe(200);
    expect((await h.request(`/api/v2/activities/a_${b.activityId}`, withB)).status).toBe(200);
    expect((await h.request(`/api/v2/tags/l_${b.tagId}`, withB)).status).toBe(200);
    expect((await h.request(`/api/v2/custom-fields/cf_${b.customFieldId}`, withB)).status).toBe(
      200,
    );
    const queue = (await h.json('/v1/review', withB)) as { items: { id: string }[] };
    expect(queue.items.map((i) => i.id)).toContain(b.reviewItemId);
  });

  it("A's key gets 404 for every one of B's ids, on every surface", async () => {
    const cases: [string, string][] = [
      ['/v1 member', `/v1/members/${b.memberId}`],
      ['/v1 member activity', `/v1/members/${b.memberId}/activity`],
      ['/v1 explain', `/v1/members/${b.memberId}/explain`],
      ['/v1 segment', `/v1/segments/${b.segmentId}`],
      ['/api/v2 contact', `/api/v2/contacts/c_${b.memberId}`],
      ['/api/v2 activity', `/api/v2/activities/a_${b.activityId}`],
      ['/api/v2 segment', `/api/v2/segments/s_${b.segmentId}`],
      ['/api/v2 tag', `/api/v2/tags/l_${b.tagId}`],
      ['/api/v2 custom field', `/api/v2/custom-fields/cf_${b.customFieldId}`],
      ['/community/v1 contact', '/community/v1/user/neighbour%40example.com'],
      ['/community/v1 members', '/community/v1/members?email=neighbour@example.com'],
    ];
    for (const [what, path] of cases) {
      const res = await h.request(path);
      // `/v1/members/{id}/activity` filters rather than fetches, so it answers
      // 200 with nothing; everything that names one entity is a 404.
      if (res.status === 200) {
        expect(JSON.stringify(await res.json()), what).not.toContain(b.memberId);
      } else {
        expect(res.status, `${what} → ${await res.clone().text()}`).toBe(404);
      }
    }
  });

  it("A's listings contain nothing of B's", async () => {
    const members = (await h.json('/v1/members')) as { members: unknown[]; total: number };
    expect(members.total).toBe(0);
    const review = (await h.json('/v1/review')) as { items: unknown[] };
    expect(review.items).toEqual([]);
    const tags = (await h.json('/v1/tags')) as { tags: { name: string }[] };
    expect(tags.tags.map((t) => t.name)).not.toContain('b-tag');
    const segments = (await h.json('/v1/segments')) as { segments: { name: string }[] };
    expect(segments.segments.map((s) => s.name)).not.toContain('B only');
    const fields = (await h.json('/v1/custom-fields')) as { fields: unknown[] };
    expect(fields.fields).toEqual([]);
    const contacts = (await h.json('/api/v2/contacts?cols=primaryEmail,tags,segments')) as {
      data: unknown[];
    };
    expect(contacts.data).toEqual([]);
    const activities = (await h.json('/api/v2/activities')) as { data: unknown[] };
    expect(activities.data).toEqual([]);
    const providers = (await h.json('/api/v2/providers')) as { data: { name: string }[] };
    expect(providers.data.map((p) => p.name)).not.toContain('commonroom-compat:9');
  });

  it("A's writes cannot touch B's rows", async () => {
    /*
     * The expected status is named per row rather than "400 or 404 will do".
     * Accepting either would let a route pass by refusing every caller with
     * 400, even if it never received the id. A cross-workspace id is a 404 —
     * the row is not there, and a 403 would confirm to a stranger that the id
     * they guessed exists somewhere.
     *
     * `add_to_segment` is the one 400: its input needs a `member_id` the body
     * here does not carry, so the schema refuses it before the segment id is
     * ever looked up.
     */
    const writes: [what: string, path: string, body: unknown, status: number][] = [
      ['decide B’s review item', `/v1/review/${b.reviewItemId}:decide`, { decision: 'merge' }, 404],
      ['tag B’s member', `/v1/members/${b.memberId}/tags`, { tag: 'a-tag' }, 404],
      ['add B’s member to a segment', `/v1/segments/${b.segmentId}/members`, {}, 400],
      [
        'fragment B’s member',
        `/v1/members/${b.memberId}/fragments`,
        {
          source: 'manual',
          field: 'title',
          value: 'nope',
        },
        404,
      ],
    ];
    for (const [what, path, body, status] of writes) {
      const res = await h.request(path, { method: 'POST', body: JSON.stringify(body) });
      expect(res.status, `${what} → ${await res.clone().text()}`).toBe(status);
    }
    const still = (await h.json(`/v1/members/${b.memberId}`, { token: b.token })) as {
      name?: string;
    };
    expect(still.name).toBe('Neighbour One');
  });

  /**
   * The unmerge surface (ADR 0016). These are the writes that would hurt most
   * across a tenant boundary — undoing somebody else's merge is a change to who
   * their community thinks people are — and the answer has to be 404 rather
   * than 403: RLS means the row is not there, and a 403 would confirm to a
   * stranger that the id they guessed exists somewhere.
   */
  it("A's key cannot read, undo or split anything of B's on the unmerge surface", async () => {
    const cases: [string, string, RequestInit][] = [
      ['undo B’s merge', `/v1/links/${b.linkId}?reason=tenant-test`, { method: 'DELETE' }],
      [
        'split B’s account out',
        `/v1/members/${b.memberId}/split`,
        { method: 'POST', body: JSON.stringify({ identity_id: b.identityIds[0] }) },
      ],
      [
        'change B’s connection',
        `/v1/connections/${b.connectionId}`,
        { method: 'PATCH', body: JSON.stringify({ config: { org: 'stolen' } }) },
      ],
    ];
    for (const [what, path, init] of cases) {
      const res = await h.request(path, {
        ...init,
        ...(path.startsWith('/v1/connections/') ? { token: h.adminToken } : {}),
      });
      expect(res.status, `${what} → ${await res.clone().text()}`).toBe(404);
      // Not a 500: an id from another workspace is a caller's mistake, and a
      // 500 both says "we crashed" and files a bug report on every probe.
      expect((await res.json()) as { error: { code: string } }).toMatchObject({
        error: { code: 'NOT_FOUND' },
      });
    }

    const links = (await h.json('/v1/links', { token: b.token })) as {
      links: { linkId: string }[];
    };
    expect(links.links.map((l) => l.linkId)).toContain(b.linkId);
  });

  it("A's audit trail, links and connections contain nothing of B's", async () => {
    const links = (await h.json('/v1/links')) as { links: unknown[]; total: number };
    expect(links.total).toBe(0);
    // A's own setup records rows (`connection.created`); none of them is B's.
    const audit = (await h.json('/v1/audit?limit=200')) as { events: unknown[]; total: number };
    expect(audit.events).toHaveLength(audit.total);
    const trail = JSON.stringify(audit.events);
    expect(trail).not.toContain(b.connectionId);
    expect(trail).not.toContain(b.linkId);
    expect(trail).not.toContain(b.memberId);
    const connections = (await h.json('/v1/connections')) as { connections: { id: string }[] };
    expect(connections.connections.map((c) => c.id)).not.toContain(b.connectionId);
    const stats = (await h.json('/v1/stats')) as { members: { active: number } };
    expect(stats.members.active).toBe(0);
  });

  /**
   * `list_connections` is the read a dashboard makes on every page load, and a
   * connection row is where a credential and a private channel list live.
   */
  it('the connections listing carries no config and no credential', async () => {
    const listed = (await h.json('/v1/connections', { token: b.token })) as {
      connections: Record<string, unknown>[];
    };
    expect(listed.connections.length).toBeGreaterThan(0);
    for (const row of listed.connections) {
      expect(Object.keys(row)).not.toContain('config');
      expect(Object.keys(row)).not.toContain('credentials');
      expect(row.hasCredentials).toBeTypeOf('boolean');
      expect(row.internal).toBeTypeOf('boolean');
    }
  });

  it("A's erasure request cannot erase B's contact", async () => {
    const res = await h.request('/community/v1/user/neighbour%40example.com', {
      method: 'DELETE',
      token: h.adminToken,
    });
    expect(res.status).toBe(404);
    const survived = (await h.json('/community/v1/user/neighbour%40example.com', {
      token: b.token,
    })) as { member_id: string }[];
    expect(survived[0]?.member_id).toBe(b.memberId);
  });
});

// ---------------------------------------------------------------------------
// Undoing a person's decision
// ---------------------------------------------------------------------------

/**
 * The two settings that decide what every count in the workspace means: who is
 * staff, and how long a question may sit. `docs/api.md`'s role table excludes
 * a `member` — `read` + `write` — from these settings. The route must enforce
 * that boundary rather than accepting the `write` scope a member holds.
 */
describe.skipIf(databaseUrl() === null)('the workspace settings need admin', () => {
  let h: ApiHarness;

  beforeAll(async () => {
    h = await apiHarness();
  });
  afterAll(async () => {
    await h?.close();
  });

  it('a write key may read them', async () => {
    const res = await h.request('/v1/settings');
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toMatchObject({ teamDomains: [], teamTag: 'team' });
  });

  it('but may not change them, and nothing moves', async () => {
    const res = await h.request('/v1/settings', {
      method: 'PATCH',
      body: JSON.stringify({ team_domains: ['acme.io'] }),
    });
    expect(res.status).toBe(403);
    const after = (await h.json('/v1/settings')) as { teamDomains: string[] };
    expect(after.teamDomains).toEqual([]);
  });

  it('an admin key can', async () => {
    const res = await h.request('/v1/settings', {
      method: 'PATCH',
      token: h.adminToken,
      body: JSON.stringify({ team_domains: ['@Acme.IO'], reply_sla_hours: 6 }),
    });
    expect(res.status, await res.clone().text()).toBe(200);
    // Normalised on the way in: one setting, however somebody wrote it.
    expect(await res.json()).toMatchObject({ teamDomains: ['acme.io'], replySlaHours: 6 });
  });

  it('refuses addresses as team domains and explains disabled billing (A-admin-1, A-admin-4)', async () => {
    const invalid = await h.request('/v1/settings', {
      method: 'PATCH',
      token: h.adminToken,
      body: JSON.stringify({ team_domains: ['bob@acme.io'] }),
    });
    expect(invalid.status).toBe(400);
    expect(await invalid.text()).toContain('not a domain');
    expect(await h.json('/v1/settings')).toMatchObject({ teamDomains: ['acme.io'] });
    const cap = await h.request('/v1/settings', {
      method: 'PATCH',
      token: h.adminToken,
      body: JSON.stringify({ usage_cap_events: 100 }),
    });
    expect(cap.status).toBe(409);
    expect(await cap.text()).toContain('billing is off on this instance');
  });

  it('refuses a reply window longer than a year as USAGE, and accepts a year', async () => {
    const set = (hours: number) =>
      h.request('/v1/settings', {
        method: 'PATCH',
        token: h.adminToken,
        body: JSON.stringify({ reply_sla_hours: hours }),
      });
    const refused = await set(8761);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: { code: 'USAGE' } });
    const year = await set(8760);
    expect(year.status, await year.clone().text()).toBe(200);
    expect(await year.json()).toMatchObject({ replySlaHours: 8760 });
  });
});

/**
 * A pin is what somebody reached for when the matcher kept getting a pair
 * wrong. The database defends it against `system` and `import` actors only, and
 * every REST call is an `api` actor — so without a scope check any key with
 * `write` could sweep away a decision a person made. `write` is the scope a
 * Zapier integration gets.
 */
describe.skipIf(databaseUrl() === null)('a pinned merge is not an ordinary merge', () => {
  let h: ApiHarness;
  let pinned: string;
  let ordinary: string;
  let memberId: string;
  let identityId: string;

  beforeAll(async () => {
    h = await apiHarness();
    const seeded = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const [conn] = await tx
        .insert(schema.connections)
        .values({ kind: 'github' as const, name: 'pins' })
        .returning({ id: schema.connections.id });
      const make = async (externalId: string) => {
        const [m] = await tx.insert(schema.members).values({}).returning({
          id: schema.members.id,
        });
        const [i] = await tx
          .insert(schema.identities)
          .values({
            connectionId: conn?.id as string,
            sourceKind: 'github' as const,
            externalId,
            memberId: m?.id as string,
          })
          .returning({ id: schema.identities.id, memberId: schema.identities.memberId });
        return i as { id: string; memberId: string };
      };
      const a = await make('pin-a');
      const b = await make('pin-b');
      const c = await make('plain-a');
      const d = await make('plain-b');
      const p = await link(tx, a.id, b.id, linkMeta({ pinned: true, createdBy: { type: 'user' } }));
      const o = await link(tx, c.id, d.id, linkMeta());
      // The member id *after* the merge, which is the one the split route names.
      const [after] = await tx
        .select({ memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(eq(schema.identities.id, a.id));
      return {
        pinned: p.linkId,
        ordinary: o.linkId,
        identityId: a.id,
        memberId: after?.memberId ?? a.memberId,
      };
    });
    pinned = seeded.pinned;
    ordinary = seeded.ordinary;
    identityId = seeded.identityId;
    memberId = seeded.memberId;
  });
  afterAll(async () => {
    await h?.close();
  });

  it('a write key undoes an ordinary merge', async () => {
    const res = await h.request(`/v1/links/${ordinary}?reason=wrong`, { method: 'DELETE' });
    expect(res.status, await res.clone().text()).toBe(200);
  });

  it('a write key cannot undo a pinned one, and the link survives', async () => {
    const res = await h.request(`/v1/links/${pinned}?reason=wrong`, { method: 'DELETE' });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: 'CONFLICT' } });

    const links = (await h.json('/v1/links')) as { links: { linkId: string }[] };
    expect(links.links.map((l) => l.linkId)).toContain(pinned);
  });

  it('nor can it sweep one away through a split', async () => {
    const res = await h.request(`/v1/members/${memberId}/split`, {
      method: 'POST',
      body: JSON.stringify({ identity_id: identityId, reason: 'wrong' }),
    });
    expect(res.status).toBe(409);
  });

  it('an admin key can, but only with a reason', async () => {
    const noReason = await h.request(`/v1/links/${pinned}`, {
      method: 'DELETE',
      token: h.adminToken,
    });
    expect(noReason.status).toBe(400);

    const res = await h.request(`/v1/links/${pinned}?reason=the%20pin%20was%20wrong`, {
      method: 'DELETE',
      token: h.adminToken,
    });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toMatchObject({ removed: true });
  });
});

// ---------------------------------------------------------------------------
// What one request may cost
// ---------------------------------------------------------------------------

describe.skipIf(databaseUrl() === null)('bodies and parameters are bounded', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
  });
  afterAll(async () => {
    await h?.close();
  });

  /** A JSON body comfortably over the ceiling, without building one in memory twice. */
  const oversized = () =>
    JSON.stringify({ id: 'big', bio: 'x'.repeat(DEFAULT_MAX_BODY_BYTES + 1024) });

  it('refuses an oversized body on every surface that reads one', async () => {
    const paths = [
      '/community/v1/source/1/user',
      '/community/v1/source/1/activity',
      '/community/v1/tags',
      '/api/v2/segments',
      '/v1/tags',
    ];
    for (const path of paths) {
      const res = await h.request(path, { method: 'POST', body: oversized() });
      expect(res.status, path).toBe(413);
    }
    // PATCH reads a body too, and the cap is on the reader rather than on the
    // verb — a route added with a new method must not get an unbounded one.
    const patched = await h.request('/v1/connections/00000000-0000-4000-8000-000000000000', {
      token: h.adminToken,
      method: 'PATCH',
      body: oversized(),
    });
    expect(patched.status).toBe(413);
  });

  it('a DELETE body cannot override the link named by the path', async () => {
    const res = await h.request('/v1/links/00000000-0000-4000-8000-000000000000', {
      method: 'DELETE',
      body: JSON.stringify({ link_id: 'somebody-elses', reason: 'Wrong person' }),
    });
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain('somebody-elses');
  });

  it('renders the 413 in each surface’s own vocabulary', async () => {
    const ours = (await h.request('/v1/tags', { method: 'POST', body: oversized() })).clone();
    expect(await ours.json()).toMatchObject({ error: { code: 'PAYLOAD_TOO_LARGE' } });

    const compat = await h.request('/community/v1/tags', { method: 'POST', body: oversized() });
    expect(await compat.json()).toMatchObject({ reason: 'invalid-request-body' });

    const v2 = await h.request('/api/v2/segments', { method: 'POST', body: oversized() });
    expect(await v2.json()).toMatchObject({
      success: false,
      error: { code: 'invalid_parameters' },
    });
  });

  it('refuses a body whose Content-Length is over the ceiling before reading it', async () => {
    const res = await h.request('/community/v1/source/1/user', {
      method: 'POST',
      headers: { 'content-length': String(DEFAULT_MAX_BODY_BYTES * 4) },
      body: JSON.stringify({ id: 'small', fullName: 'Small' }),
    });
    expect(res.status).toBe(413);
  });

  it('refuses a push carrying more tags than a person could have', async () => {
    const res = await h.request(
      '/community/v1/source/1/user',
      post({
        id: 'many-tags',
        fullName: 'Many Tags',
        tags: Array.from({ length: MAX_TAGS + 1 }, (_, i) => ({ type: 'name', name: `t${i}` })),
      }),
    );
    expect(res.status).toBe(400);
    // And nothing was written: the refusal is before the transaction.
    const tags = (await h.json('/v1/tags')) as { tags: unknown[] };
    expect(tags.tags).toEqual([]);
  });

  it('refuses more contacts in one segment push than the endpoint is for', async () => {
    const segment = (await h.json('/v1/segments', post({ name: 'Bulk' }))) as { id: string };
    const res = await h.request(`/community/v1/segments/${segment.id}`, {
      method: 'POST',
      body: JSON.stringify({
        contacts: Array.from({ length: 501 }, (_, i) => ({ email: `p${i}@example.com` })),
      }),
    });
    expect(res.status).toBe(400);
  });

  it('truncates an overlong field rather than failing the push', async () => {
    const res = await h.request(
      '/community/v1/source/1/user',
      post({ id: 'long-bio', fullName: 'Long Bio', bio: 'b'.repeat(20_000) }),
    );
    expect(res.status).toBe(202);
    const memberId = ((await res.json()) as { memberId: string }).memberId;
    const member = (await h.json(`/v1/members/${memberId}?fields=profile`)) as {
      profile: { bio?: string };
    };
    expect((member.profile.bio ?? '').length).toBeLessThanOrEqual(8_192);
  });

  /**
   * `POST /source/{id}/user` creates the connection on first use, so the path
   * parameter is a row somebody else chose to make. Both halves of the bound
   * matter: the shape stops a source id that is a kilobyte of anything, and
   * the count stops one `write` key filling the graph with push sources nobody
   * meant to create.
   */
  it('refuses a source id that is not one', async () => {
    for (const sourceId of ['x'.repeat(200), '../../etc', 'a b', '%00', '-leading']) {
      const res = await h.request(
        `/community/v1/source/${encodeURIComponent(sourceId)}/user`,
        post({ id: 'u', fullName: 'U' }),
      );
      expect(res.status, sourceId).toBe(400);
    }
  });

  it('caps the connections a push can auto-create', async () => {
    const capped = await apiHarness();
    try {
      // Fill the workspace to the cap directly: the point is the guard, not the
      // two hundred round trips it takes to reach it through HTTP.
      await capped.t.db.tenant(capped.workspaceId, (tx) =>
        tx.insert(schema.connections).values(
          Array.from({ length: MAX_COMPAT_CONNECTIONS }, (_, i) => ({
            kind: 'generic' as const,
            name: `commonroom-compat:seed-${i}`,
            config: { connector: 'commonroom-compat', sourceId: `seed-${i}` },
          })),
        ),
      );
      const res = await capped.request(
        '/community/v1/source/one-too-many/user',
        post({ id: 'u', fullName: 'U' }),
      );
      expect(res.status).toBe(400);
      expect(((await res.json()) as { message: string }).message).toContain('push sources');

      // A source id that already exists still works: the cap is on creating
      // them, not on using them.
      const existing = await capped.request(
        '/community/v1/source/seed-0/user',
        post({ id: 'u', fullName: 'U' }),
      );
      expect(existing.status).toBe(202);
    } finally {
      await capped.close();
    }
  });

  it('refuses a cursor pointing past the paging limit', async () => {
    const deep = Buffer.from(JSON.stringify({ o: MAX_CURSOR_OFFSET + 1 })).toString('base64url');
    const res = await h.request(`/api/v2/contacts?cursor=${deep}`);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: 'invalid_parameters' } });
  });

  it('a forged cursor still only pages this workspace', async () => {
    const forged = Buffer.from(JSON.stringify({ o: 0, workspace: 'somebody-else' })).toString(
      'base64url',
    );
    const res = await h.request(`/api/v2/contacts?cursor=${forged}`);
    expect(res.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// Parameters that are not values
// ---------------------------------------------------------------------------

describe.skipIf(databaseUrl() === null)('hostile parameters', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
    await h.request(
      '/community/v1/source/1/user',
      post({ id: 'p-1', fullName: 'Present Person', email: 'present@example.com' }),
    );
  });
  afterAll(async () => {
    await h?.close();
  });

  /**
   * `sort` is looked up in a table and the *result* is interpolated into the
   * ORDER BY as a raw identifier, so a key that resolves to something inherited
   * from `Object.prototype` could reach the database as SQL. A `Map` has no
   * prototype chain; an unknown sort is a miss and falls back to `id`.
   */
  it('a prototype key in `sort` is an unknown sort, not SQL', async () => {
    for (const sort of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
      const res = await h.request(`/api/v2/contacts?sort=${encodeURIComponent(sort)}`);
      expect(res.status, sort).toBe(200);
      expect(((await res.json()) as { data: unknown[] }).data).toHaveLength(1);
    }
  });

  it('a prototype key in a tag’s entityTypes cannot become a null in the response', async () => {
    const created = await h.request('/community/v1/tags', {
      method: 'POST',
      body: JSON.stringify({ name: 'proto', entityTypes: ['constructor', '__proto__', 'contact'] }),
    });
    expect(created.status).toBe(201);
    const body = (await created.json()) as { entityTypes: unknown[] };
    // Only a recognised field name, with no `null` from stringifying an
    // inherited function in an array.
    expect(body.entityTypes).toEqual(['member']);
  });

  it('a sort or direction it has never heard of is a preference, not a 500', async () => {
    expect((await h.request('/api/v2/contacts?sort=lead_score')).status).toBe(200);
    expect((await h.request('/api/v2/contacts?direction=sideways')).status).toBe(400);
  });

  it('a timestamp that is not one is a 400 naming the field, not a database error', async () => {
    const res = await h.request(
      '/community/v1/source/1/activity',
      post({
        id: 'bad-time',
        activityType: 'logged_in',
        user: { id: 'p-1' },
        timestamp: "now'); drop table observations; --",
      }),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { message: string };
    expect(body.message).toContain('is not a timestamp');
    // The table is still there, which is what the parameterised query already
    // guaranteed; this asserts the guarantee rather than assuming it.
    expect((await h.request('/v1/members')).status).toBe(200);
  });

  it.each([
    '0000-01-01T00:00:00Z',
    '10000-01-01T00:00:00Z',
    '+010000-01-01T00:00:00Z',
    '-000001-01-01T00:00:00Z',
    '2026-02-30',
    'June 31 2026',
  ])('a timestamp no day or column has (%s) is a 400 too', async (timestamp) => {
    const res = await h.request(
      '/community/v1/source/1/activity',
      post({ id: 'far-time', activityType: 'logged_in', user: { id: 'p-1' }, timestamp }),
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toContain('is not a timestamp');
  });

  it('a lookup value full of SQL is a lookup value', async () => {
    const nasty = encodeURIComponent("' or 1=1 --");
    expect((await h.request(`/community/v1/members?email=${nasty}`)).status).toBe(404);
    expect((await h.request(`/community/v1/members?github=${nasty}`)).status).toBe(404);
    expect((await h.request(`/v1/members?query=${nasty}`)).status).toBe(200);
  });

  it('the path names the member, whatever the body says', async () => {
    const mine = (await h.json('/v1/members')) as { members: { memberId: string }[] };
    const memberId = mine.members[0]?.memberId as string;
    const res = await h.request(`/v1/members/${memberId}/tags`, {
      method: 'POST',
      body: JSON.stringify({
        tag: 'from-body',
        // A body that tries to redirect the write at somebody else. The path is
        // what the audit row will say, so the path is what has to happen.
        member_id: '00000000-0000-4000-8000-000000000000',
      }),
    });
    expect(res.status, await res.clone().text()).toBe(201);
    const member = (await h.json(`/v1/members/${memberId}`)) as { tags: string[] };
    expect(member.tags).toContain('from-body');
  });

  it('an activityType that is not an id is refused before it reaches the graph', async () => {
    for (const activityType of ['A'.repeat(200), 'Drop Table', '../../etc/passwd', '']) {
      const res = await h.request(
        '/community/v1/source/1/activity',
        post({ id: `t-${activityType.length}`, activityType, user: { id: 'p-1' } }),
      );
      expect(res.status, activityType).toBe(400);
    }
  });
});

// ---------------------------------------------------------------------------
// What a failure says, and what it costs
// ---------------------------------------------------------------------------

describe.skipIf(databaseUrl() === null)('failures say little and cost little', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
  });
  afterAll(async () => {
    await h?.close();
  });

  it('only /healthz and /openapi.json answer without a key', async () => {
    for (const path of ['/healthz', '/openapi.json']) {
      expect((await h.request(path, { token: null })).status, path).toBe(200);
    }
    for (const path of [
      '/v1/members',
      '/v1/tags',
      '/community/v1/api-token-status',
      '/community/v1/activityTypes',
      '/community/v1/members?email=a@b.com',
      '/api/v2/me',
      '/api/v2/api-token-status',
      '/api/v2/contacts',
      '/api/v2/lead-scores',
    ]) {
      expect((await h.request(path, { token: null })).status, path).toBe(401);
    }
  });

  it('every response carries a request id, and echoes a sane one back', async () => {
    const fresh = await h.request('/healthz', { token: null });
    expect(fresh.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);

    const echoed = await h.request('/healthz', {
      token: null,
      headers: { 'x-request-id': 'trace-abc-123' },
    });
    expect(echoed.headers.get('x-request-id')).toBe('trace-abc-123');

    // A header a stranger controls ends up in a log file, so it has to look
    // like an id before it is adopted.
    const junk = await h.request('/healthz', {
      token: null,
      headers: { 'x-request-id': 'a'.repeat(500) },
    });
    expect(junk.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('the log line names the request and the key, and never the credential', async () => {
    const lines: { message: string; fields: Record<string, unknown> }[] = [];
    const logged = await apiHarness({
      requestLog: (message, fields) => lines.push({ message, fields }),
    });
    try {
      await logged.request('/v1/members?query=someone');
      const request = lines.find((l) => l.message === 'request');
      expect(request?.fields).toMatchObject({ method: 'GET', status: 200 });
      expect(request?.fields.ws_id).toBe(logged.workspaceId);
      const serialised = JSON.stringify(lines);
      expect(serialised).not.toContain(logged.token);
      expect(serialised.toLowerCase()).not.toContain('authorization');
      expect(serialised).not.toContain('bearer');

      // Common Room's `/user/{email}` routes carry an address in the path,
      // and an erasure request's address must not survive in the log.
      lines.length = 0;
      await logged.request('/community/v1/user/someone%40example.com');
      await logged.request('/community/v1/user/someone%40example.com', {
        method: 'DELETE',
        token: logged.adminToken,
      });
      const compat = lines.filter((l) => l.message === 'request');
      expect(compat).toHaveLength(2);
      for (const line of compat) expect(line.fields.path).toBe('/community/v1/user/[redacted]');
      expect(JSON.stringify(lines)).not.toMatch(/someone(%40|@)example\.com/);

      lines.length = 0;
      await logged.request('/invitations/pending-invite', { token: null });
      expect(lines.find((l) => l.message === 'request')?.fields.path).toBe(
        '/invitations/[redacted]',
      );
      expect(JSON.stringify(lines)).not.toContain('pending-invite');

      // A key pasted into a path where its id belongs is refused with 400;
      // the secret must not reach the request log.
      lines.length = 0;
      const pasted = await logged.request(`/v1/api-keys/${logged.token}`, {
        method: 'DELETE',
        token: logged.adminToken,
      });
      expect(pasted.status).toBeGreaterThanOrEqual(400);
      const keyLine = lines.find((l) => l.message === 'request');
      expect(keyLine?.fields.path).toBe('/v1/api-keys/[redacted]');
      expect(JSON.stringify(lines)).not.toContain(logged.token);
    } finally {
      await logged.close();
    }
  });

  it('/healthz says the database is unreachable and not why', async () => {
    const noted: unknown[] = [];
    const broken = await apiHarness({
      db: {
        analyst: () => Promise.reject(new Error('database unavailable')),
        tenant: () => Promise.reject(new Error('password authentication failed for "app"')),
        redactor: () => Promise.reject(new Error('password authentication failed for "app"')),
        keyResolution: () =>
          Promise.reject(new Error('connect ECONNREFUSED 10.0.0.7:5432 as ocmgr_key_resolver')),
        eventSweep: () =>
          Promise.reject(new Error('connect ECONNREFUSED 10.0.0.7:5432 as ocmgr_sweeper')),
        sweeper: () =>
          Promise.reject(new Error('connect ECONNREFUSED 10.0.0.7:5432 as ocmgr_sweeper')),
      },
      requestLog: (_m, fields) => noted.push(fields),
    });
    try {
      const res = await broken.request('/healthz', { token: null });
      expect(res.status).toBe(503);
      const body = await res.text();
      expect(body).toContain('unreachable');
      // The host, the port and the role stay in the log, where an operator is.
      expect(body).not.toContain('10.0.0.7');
      expect(body).not.toContain('ocmgr_key_resolver');
      expect(JSON.stringify(noted)).toContain('10.0.0.7');
    } finally {
      await broken.close();
    }
  });

  it('a stream of guesses is rate limited without a database read each time', async () => {
    const tight = await apiHarness({ rateLimit: { limit: 3, intervalSeconds: 60 } });
    try {
      const guess = () =>
        tight.request('/v1/members', {
          token: `ocmgr_live_${'a'.repeat(32)}_${'z'.repeat(43)}`,
        });
      expect((await guess()).status).toBe(401);
      expect((await guess()).status).toBe(401);
      expect((await guess()).status).toBe(401);
      // Then the anonymous budget is gone and the answer stops costing a lookup.
      const limited = await guess();
      expect(limited.status).toBe(429);
      expect(limited.headers.get('Retry-After')).toMatch(/^\d+$/);
      // A real key is untouched by somebody else's guessing: the anonymous
      // budget is charged on failure, so a token that resolves never spends it.
      expect((await tight.request('/v1/members')).status).toBe(200);
    } finally {
      await tight.close();
    }
  });

  it('an error body never carries SQL, a stack or a table name', async () => {
    const responses = await Promise.all([
      h.request('/v1/members/not-a-uuid'),
      h.request('/v1/members?limit=lots'),
      h.request('/v1/tags', { method: 'POST', body: '{' }),
      h.request('/api/v2/contacts/c_nope'),
      h.request('/community/v1/members'),
      h.request('/community/v1/user/nobody%40example.com'),
    ]);
    for (const res of responses) {
      const body = await res.text();
      expect(body, body).not.toMatch(/\bselect\b .* \bfrom\b/i);
      expect(body, body).not.toMatch(/ at .*\.ts:\d+/);
      expect(body, body).not.toContain('node_modules');
      expect(body, body).not.toMatch(/\b(observations|identities|api_keys)\b/);
    }
  });
});

// ---------------------------------------------------------------------------
// The web UI mounted over the API
// ---------------------------------------------------------------------------

/**
 * `mountWebUi` is a wildcard `GET *` under every API route, which is the one
 * shape of mount that can quietly take over an address somebody else meant to
 * own. Three things have to hold, and none of them is visible by looking at a
 * working page:
 *
 * - a request under an API prefix is *never* a file, so a mistyped `/v1` route
 *   still answers the JSON 404 the error contract promises;
 * - a path is only ever a file inside `dist`, in any encoding and through any
 *   symlink somebody dropped in a build directory;
 * - `index.html` is the fallback for a *navigation*, not for every miss — a
 *   `fetch()` that gets a 200 and a document instead of a 404 is a bug that
 *   surfaces as an unparseable response somewhere else entirely.
 */
describe.skipIf(databaseUrl() === null)('the web UI mount', () => {
  let h: ApiHarness;
  let root: string;
  let outside: string;

  const html = { headers: { accept: 'text/html,application/xhtml+xml' } };

  beforeAll(async () => {
    outside = mkdtempSync(join(tmpdir(), 'ocmgr-secret-'));
    writeFileSync(join(outside, 'secret.txt'), 'SUPER-SECRET-TOKEN');
    root = mkdtempSync(join(tmpdir(), 'ocmgr-web-'));
    mkdirSync(join(root, 'assets'));
    writeFileSync(join(root, 'index.html'), '<!doctype html><title>ocmgr</title>');
    writeFileSync(join(root, 'assets', 'index-DPqcvsl3.js'), 'console.log(1)');
    writeFileSync(join(root, 'robots.txt'), 'User-agent: *\n');
    // A symlink out of the build directory: the thing a lexical containment
    // check passes and a real one does not.
    symlinkSync(join(outside, 'secret.txt'), join(root, 'escape.txt'));
    h = await apiHarness({ webRoot: root });
  });
  afterAll(async () => {
    await h?.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it('serves the app at / and on its own client-side routes', async () => {
    for (const path of ['/', '/members/8f3a', '/merges']) {
      const res = await h.request(path, { ...html, token: null });
      expect(res.status, path).toBe(200);
      expect(res.headers.get('content-type'), path).toContain('text/html');
      expect(await res.text(), path).toContain('<title>ocmgr</title>');
    }
  });

  it('never answers an API prefix with a page, even for a browser', async () => {
    // `/auth` and `/webhooks` are reserved before they are mounted: forgetting
    // later is silent, and looks like a working page.
    for (const path of [
      '/v1/nope',
      '/v1/members/not-a-route/x',
      '/community/v1/nope',
      '/api/v2/nope',
      '/auth/callback',
      '/webhooks/slack',
      '/.well-known/anything',
      '/openapi.json/x',
    ]) {
      const res = await h.request(path, { ...html, token: null });
      const body = await res.text();
      expect(body, path).not.toContain('<!doctype html>');
      expect(res.headers.get('content-type') ?? '', path).toContain('application/json');
    }
    // And the two unauthenticated API routes still answer as themselves.
    expect((await h.request('/healthz', { ...html, token: null })).status).toBe(200);
    expect((await h.request('/openapi.json', { ...html, token: null })).status).toBe(200);
  });

  it('a fetch that misses gets the JSON 404, not the app', async () => {
    for (const accept of ['application/json', 'text/plain']) {
      const res = await h.request('/nope/nothing/here', {
        headers: { accept },
        token: null,
      });
      expect(res.status, accept).toBe(404);
      expect(await res.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
    }
    // No Accept header at all is not a navigation either.
    const bare = await h.request('/nope/nothing/here', { token: null });
    expect(bare.status).toBe(404);
  });

  it('reads no file outside the build directory, in any spelling', async () => {
    const attempts = [
      '/%2e%2e/%2e%2e/etc/passwd',
      '/..%2f..%2fetc/passwd',
      '/%2e%2e%2f%2e%2e%2fetc%2fpasswd',
      '/assets/..%2f..%2f..%2fetc%2fpasswd',
      `/..%2f${encodeURIComponent(outside.split('/').pop() as string)}%2fsecret.txt`,
      '/%00',
      '/index.html%00.png',
      '/%c0%ae%c0%ae/etc/passwd',
      '/....//....//etc/passwd',
      '/\\..\\..\\etc\\passwd',
      // The symlink is inside `dist` and points out of it.
      '/escape.txt',
      '/assets/../escape.txt',
    ];
    for (const path of attempts) {
      const res = await h.request(path, { ...html, token: null });
      const body = await res.text();
      expect(body, path).not.toContain('SUPER-SECRET-TOKEN');
      expect(body, path).not.toContain('root:');
      // Either the SPA (a navigation to an address it does not know) or a 404 —
      // never a file from outside.
      expect([200, 404], path).toContain(res.status);
      if (res.status === 200) expect(body, path).toContain('<title>ocmgr</title>');
    }
  });

  it('caches the hashed bundle for a year and nothing else', async () => {
    const asset = await h.request('/assets/index-DPqcvsl3.js', { token: null });
    expect(asset.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');

    // `index.html` must not be, or a deploy is invisible; and neither must a
    // root file whose name never changes while its content does.
    for (const path of ['/', '/robots.txt']) {
      const res = await h.request(path, { ...html, token: null });
      expect(res.headers.get('cache-control'), path).toBe('no-cache');
    }
  });

  it('limits SPA resources to the bundle, local API and generated images', async () => {
    for (const path of ['/', '/review']) {
      const res = await h.request(path, { ...html, token: null });
      expect(res.status, path).toBe(200);
      const directives = (res.headers.get('content-security-policy') ?? '')
        .split(';')
        .map((directive) => directive.trim());
      expect(directives, path).toContain("img-src 'self' data: blob:");
      expect(directives, path).toContain("script-src 'self'");
      expect(directives, path).toContain("connect-src 'self'");
      expect(directives, path).toEqual(
        expect.arrayContaining([
          "default-src 'none'",
          "style-src 'self'",
          "style-src-attr 'none'",
          "script-src-attr 'none'",
          "font-src 'self'",
          "worker-src 'self'",
          "frame-src 'none'",
          "form-action 'self'",
        ]),
      );
      expect(directives.join(';'), path).not.toMatch(/unsafe-|\*/);
      expect(res.headers.get('referrer-policy'), path).toBe('no-referrer');
    }
  });

  it('sends the headers that stop the page being framed or sniffed', async () => {
    const res = await h.request('/', { ...html, token: null });
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    const csp = res.headers.get('content-security-policy') ?? '';
    // The API is this same origin, so a framed UI is a framed API session.
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("base-uri 'none'");
    // Nothing anywhere advertises the stack.
    expect(res.headers.get('x-powered-by')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The same questions, asked with a cookie
// ---------------------------------------------------------------------------

/**
 * A session is the second credential the resolver takes. Key isolation does
 * not prove session isolation: RLS is scoped by
 * `db.tenant(principal.workspaceId)`, and a session's workspace comes
 * from a *different place* — the row Better Auth wrote when the person last
 * chose one — so "a key cannot reach another workspace" says nothing at all
 * about whether a cookie can.
 *
 * The four things worth proving, and each is a distinct failure:
 *
 * 1. a member of A cannot read B, by any of B's ids;
 * 2. a member cannot do an owner's work, and an owner can;
 * 3. signing out is not a client-side gesture;
 * 4. a signed-in person with no workspace is told what to do about it, in a
 *    way that does not send the browser back to a sign-in page it just left.
 */
describe.skipIf(databaseUrl() === null)('a session from one workspace cannot reach another', () => {
  let h: ApiHarness;
  /** A's owner, A's plain member, and a member of B alone. */
  let owner: string[];
  let member: string[];
  let neighbour: string[];
  let otherWorkspace: string;
  let bMemberId: string;
  let bReviewItemId: string;
  let bSegmentId: string;

  beforeAll(async () => {
    h = await apiHarness({ auth: true });
    otherWorkspace = await (h.workspace as (n: string) => Promise<string>)('Neighbour');

    owner = await (h.signIn as NonNullable<ApiHarness['signIn']>)('owner@a.example', {
      role: 'owner',
    });
    member = await (h.signIn as NonNullable<ApiHarness['signIn']>)('member@a.example', {
      role: 'member',
    });
    neighbour = await (h.signIn as NonNullable<ApiHarness['signIn']>)('owner@b.example', {
      workspaceId: otherWorkspace,
      role: 'owner',
    });

    // Populate B through B's own session, so nothing here depends on a key.
    const pushed = (await h.json('/community/v1/source/11/user', {
      ...post({ id: 'b-session-1', fullName: 'Bea Nightingale', email: 'bea@b.example' }),
      cookies: neighbour,
      token: null,
    })) as { memberId: string; identityId: string };
    bMemberId = pushed.memberId;
    await h.json('/community/v1/source/11/user', {
      ...post({ id: 'b-session-2', fullName: 'Bea Nightingale', email: 'bea2@b.example' }),
      cookies: neighbour,
      token: null,
    });
    const segment = (await h.json('/v1/segments', {
      ...post({ name: 'b-only' }),
      cookies: neighbour,
      token: null,
    })) as { segmentId?: string; id?: string };
    bSegmentId = (segment.segmentId ?? segment.id) as string;
    const review = await h.t.db.tenant(otherWorkspace, async (tx) => {
      const [row] = await tx.select().from(schema.reviewItems).limit(1);
      return row?.id;
    });
    bReviewItemId = review ?? '00000000-0000-4000-8000-000000000000';
  });
  afterAll(async () => {
    await h?.close();
  });

  it("B's owner can read B, so the tests below are testing isolation", async () => {
    const res = await h.request(`/v1/members/${bMemberId}`, { cookies: neighbour, token: null });
    expect(res.status).toBe(200);
  });

  it("A's member gets 404 for every one of B's ids", async () => {
    const paths = [
      `/v1/members/${bMemberId}`,
      `/v1/members/${bMemberId}/explain`,
      `/v1/segments/${bSegmentId}`,
      `/community/v1/members/${bMemberId}`,
    ];
    for (const path of paths) {
      const res = await h.request(path, { cookies: member, token: null });
      // 404, not 403: telling a stranger that an id exists somewhere else is
      // the leak. The same rule the key tests hold to.
      expect(res.status, path).toBe(404);
    }
    const decided = await h.request(`/v1/review/${bReviewItemId}:decide`, {
      ...post({ decision: 'skip' }),
      cookies: member,
      token: null,
    });
    expect([404, 400]).toContain(decided.status);
  });

  it("A's listings contain nothing of B's", async () => {
    const members = (await h.json('/v1/members', { cookies: member, token: null })) as {
      members: { memberId: string }[];
    };
    expect(members.members.map((m) => m.memberId)).not.toContain(bMemberId);
    const segments = (await h.json('/v1/segments', { cookies: member, token: null })) as {
      segments: { segmentId?: string; id?: string }[];
    };
    expect(segments.segments.map((s) => s.segmentId ?? s.id)).not.toContain(bSegmentId);
    const review = (await h.json('/v1/review', { cookies: member, token: null })) as {
      items: { id: string }[];
    };
    expect(review.items.map((i) => i.id)).not.toContain(bReviewItemId);
  });

  it("A's member cannot see B's keys, and cannot see A's either", async () => {
    for (const jar of [member, neighbour]) {
      const res = await h.request('/v1/api-keys', { cookies: jar, token: null });
      // The neighbour is an owner, so they see their own workspace's keys; the
      // member is not, so they see none of anybody's.
      expect([200, 403]).toContain(res.status);
    }
    const asMember = await h.request('/v1/api-keys', { cookies: member, token: null });
    expect(asMember.status).toBe(403);
    const asNeighbour = (await h.json('/v1/api-keys', { cookies: neighbour, token: null })) as {
      keys: unknown[];
    };
    // B has no keys of its own; A's three are A's, and this is B's session.
    expect(asNeighbour.keys).toEqual([]);
  });

  it('a member cannot create a key and an owner can, once', async () => {
    const refused = await h.request('/v1/api-keys', {
      ...post({ name: 'from a member', scopes: ['read'] }),
      cookies: member,
      token: null,
    });
    expect(refused.status).toBe(403);
    const body = (await refused.json()) as { error: { message: string; hint?: string } };
    // The fix is a person, not a flag: a member is told who can do it.
    expect(`${body.error.message} ${body.error.hint ?? ''}`).toMatch(/owner/i);

    const created = await h.request('/v1/api-keys', {
      ...post({ name: 'from an owner', scopes: ['read', 'write'] }),
      cookies: owner,
      token: null,
    });
    expect(created.status, await created.clone().text()).toBe(201);
    const key = (await created.json()) as { token: string; createdBy: string; id: string };
    expect(key.token).toMatch(/^ocmgr_live_/);
    // The key knows whose it is, which is the whole point of `created_by`.
    expect(key.createdBy).toBe('owner@a.example');

    const listed = (await h.json('/v1/api-keys', { cookies: owner, token: null })) as {
      keys: { id: string; createdBy: string | null; prefix: string }[];
    };
    const mine = listed.keys.find((k) => k.id === key.id);
    expect(mine?.createdBy).toBe('owner@a.example');
    // The list never repeats the secret, only the prefix.
    expect(JSON.stringify(listed)).not.toContain(key.token.split('_').slice(3).join('_'));

    const used = await h.request('/v1/stats', { token: key.token });
    expect(used.status).toBe(200);
  });

  it('an admin key can list and revoke, but cannot mint its successor', async () => {
    const refused = await h.request('/v1/api-keys', {
      ...post({ name: 'a key minting a key', scopes: ['admin'] }),
      token: h.adminToken,
    });
    expect(refused.status).toBe(403);
    const listed = (await h.json('/v1/api-keys', { token: h.adminToken })) as {
      keys: { id: string }[];
    };
    expect(listed.keys.length).toBeGreaterThan(0);
  });

  it('signing out is not a client-side gesture', async () => {
    const jar = await (h.signIn as NonNullable<ApiHarness['signIn']>)('leaver@a.example', {
      role: 'member',
    });
    expect((await h.request('/v1/stats', { cookies: jar, token: null })).status).toBe(200);
    const out = await h.request('/auth/sign-out', {
      method: 'POST',
      cookies: jar,
      token: null,
      body: '{}',
    });
    expect(out.status).toBe(200);
    // The browser still holds the cookie; the server no longer holds the row.
    expect((await h.request('/v1/stats', { cookies: jar, token: null })).status).toBe(401);
  });

  it('a session with no workspace is a 403 that names the fix, not a 401', async () => {
    /*
     * Signed in and a member of nothing: what a person is the moment they
     * follow a magic link on an instance nobody has invited them to. The
     * magic-link dance is done by hand here rather than through `signIn`,
     * because `signIn`'s whole job is to add the membership this is about not
     * having.
     */
    const asked = await h.request('/auth/sign-in/magic-link', {
      method: 'POST',
      token: null,
      body: JSON.stringify({ email: 'nobody@a.example', callbackURL: '/' }),
    });
    expect(asked.status).toBe(200);

    const jar = await (h.signIn as NonNullable<ApiHarness['signIn']>)('nobody@a.example', {
      workspaceId: otherWorkspace,
      role: 'member',
    });
    // They are in B, so B answers…
    expect((await h.request('/v1/stats', { cookies: jar, token: null })).status).toBe(200);
    // …and a session that names no workspace is signed in, and nowhere.
    await h.t.superuser.query(
      'update auth_session set active_organization_id = null where user_id = (select id from auth_user where email = $1)',
      ['nobody@a.example'],
    );
    const stranded = await h.request('/v1/stats', { cookies: jar, token: null });
    expect(stranded.status).toBe(403);
    const body = (await stranded.json()) as { error: { message: string; hint?: string } };
    expect(body.error.message).toMatch(/no active workspace/);
    // Both ways out are named, because the person cannot tell which applies.
    expect(body.error.hint).toMatch(/picker/);
    expect(body.error.hint).toMatch(/admin user create/);
    // Removing the membership ends sessions active in that workspace (ADR 0050).
    const again = await (h.signIn as NonNullable<ApiHarness['signIn']>)('nobody@a.example', {
      workspaceId: otherWorkspace,
      role: 'member',
    });
    expect((await h.request('/v1/stats', { cookies: again, token: null })).status).toBe(200);
    await h.t.system
      .delete(schema.authMember)
      .where(eq(schema.authMember.organizationId, otherWorkspace));
    expect((await h.request('/v1/stats', { cookies: again, token: null })).status).toBe(401);
  });

  it('reports the sign-in methods to a browser with no credential at all', async () => {
    const context = (await h.json('/auth/context', { token: null })) as {
      signedIn: boolean;
      methods: Record<string, boolean>;
    };
    expect(context.signedIn).toBe(false);
    expect(context.methods).toEqual({ magicLink: true, github: false, slack: false });
    expect(JSON.stringify(context)).not.toMatch(/secret|clientId/i);
  });

  it('names the person and their workspaces once they are signed in', async () => {
    const context = (await h.json('/auth/context', { cookies: owner, token: null })) as {
      signedIn: boolean;
      user: { email: string };
      workspaces: { id: string; role: string }[];
      activeWorkspaceId: string;
    };
    expect(context.signedIn).toBe(true);
    expect(context.user.email).toBe('owner@a.example');
    expect(context.activeWorkspaceId).toBe(h.workspaceId);
    expect(context.workspaces.map((w) => w.id)).toEqual([h.workspaceId]);
    expect(context.workspaces[0]?.role).toBe('owner');
    // B is not in the list, however many workspaces the instance has.
    expect(context.workspaces.map((w) => w.id)).not.toContain(otherWorkspace);
  });

  it('a bad bearer token is not quietly downgraded to the cookie beside it', async () => {
    // The browser is signed in *and* sends a revoked key. Falling through to
    // the cookie would let a page with a stale token act as the person.
    const res = await h.request('/v1/stats', {
      cookies: owner,
      token: 'ocmgr_live_00000000000000000000000000000000_notarealsecretbutwellformed',
    });
    expect(res.status).toBe(401);
    for (const authorization of ['', 'Bearer', 'Basic placeholder']) {
      const malformed = await h.request('/v1/stats', {
        cookies: owner,
        headers: { authorization },
      });
      expect(malformed.status).toBe(401);
    }
  });

  /**
   * The cross-site request forgery block.
   *
   * A session cookie is an *ambient* credential — the browser attaches it to
   * whatever asks — so another page might cause any write on `/v1` that
   * accepts one. The cookie is `SameSite=Lax`, which stops a cross-site form
   * POST, but
   * `SameSite` is computed on the registrable domain: a page on any sibling
   * subdomain of the instance is "same site" and its request carries the cookie
   * in full. So the resolver checks the origin as well, and these are the four
   * shapes that check has to get right.
   *
   * A bearer token is exempt throughout, and must be: it is not ambient, no
   * browser attaches it by itself, and every script in the world sends one with
   * no `Origin` header at all.
   */
  it('refuses a cookie-authorised write from another origin', async () => {
    const forged = await h.request('/v1/tags', {
      ...post({ name: `csrf-${Date.now()}` }),
      cookies: owner,
      token: null,
      origin: 'https://evil.example',
    });
    expect(forged.status).toBe(403);
    const body = (await forged.json()) as { error: { message: string } };
    expect(body.error.message).toMatch(/cross-site/i);

    // A sibling subdomain is a different origin and the same *site*, so it is
    // exactly what `SameSite=Lax` does not stop and what this check is for.
    const sibling = await h.request('/v1/tags', {
      ...post({ name: `csrf-sibling-${Date.now()}` }),
      cookies: owner,
      token: null,
      origin: 'https://blog.ocmgr.test',
    });
    expect(sibling.status).toBe(403);
  });

  it('refuses a cross-site form POST that declares no JSON at all', async () => {
    /*
     * The shape that gets past a check written as "reject anything that is not
     * application/json": a form can only send three content types, and
     * `text/plain` is one of them, so a page can post a JSON *body* under it
     * with no preflight to stop it.
     */
    const res = await h.request('/v1/tags', {
      method: 'POST',
      body: JSON.stringify({ name: `csrf-form-${Date.now()}` }),
      headers: { 'content-type': 'text/plain;charset=UTF-8' },
      cookies: owner,
      token: null,
      origin: 'https://evil.example',
    });
    expect(res.status).toBe(403);
  });

  it('refuses a cookie-authorised write with no origin signal at all', async () => {
    // A browser always sends one of the two on an unsafe method, so a request
    // with neither is a script — and a script's credential is a bearer token.
    const res = await h.request('/v1/tags', {
      ...post({ name: `csrf-bare-${Date.now()}` }),
      cookies: owner,
      token: null,
      origin: null,
    });
    expect(res.status).toBe(403);
    // `Sec-Fetch-Site` is the fallback when there is no `Origin`, and only its
    // two same-origin values are ours. `same-site` is the sibling subdomain.
    for (const [site, status] of [
      ['same-origin', 201],
      ['none', 201],
      ['same-site', 403],
      ['cross-site', 403],
    ] as const) {
      const attempt = await h.request('/v1/tags', {
        method: 'POST',
        body: JSON.stringify({ name: `csrf-${site}-${Date.now()}` }),
        headers: { 'content-type': 'application/json', 'sec-fetch-site': site },
        cookies: owner,
        token: null,
        origin: null,
      });
      expect(attempt.status, site).toBe(status);
    }
  });

  /**
   * The same check, on the writes it would be worst to leave out.
   *
   * `crossSiteWrite` is method-based, so `POST /v1/merges:bulk-undo`,
   * `POST /v1/audit-groups/{id}/undo` and the two segment writes are covered by
   * construction — and that is the reason to assert it rather than assume it.
   * Undoing a whole run of merges changes how many people a community has, and
   * rewriting a segment's filter changes who is in it; if this check ever became
   * a route list, these are the ones whose absence from it would cost the most
   * and show up the least.
   */
  it('refuses a cross-site bulk undo, its undo, and a segment rewrite, with the cookie attached', async () => {
    const bulk = { filter: { method: 'manual' }, reason: 'csrf probe', dry_run: true };
    const group = '00000000-0000-4000-8000-000000000000';
    // A segment to aim at, so a 404 cannot stand in for the 403 under test.
    const seeded = await h.request('/v1/segments', {
      ...post({ name: 'csrf-segment' }),
      cookies: owner,
      token: null,
    });
    expect(seeded.status, await seeded.clone().text()).toBe(201);

    /*
     * The sink writes are on this list for the reason the bulk undo is, one
     * company over: a forged `POST /v1/sinks/{id}/backfill` from a page
     * somebody was reading would walk a community into a CRM, and
     * `POST /v1/sinks` would point a new one wherever the forger liked. This is
     * the Settings → Destinations form's own protection — the SPA sends the
     * session cookie and no token, so `crossSiteWrite` is the whole of what
     * stands between that form and a page on another origin submitting it.
     */
    for (const [path, body, method] of [
      ['/v1/merges:bulk-undo', bulk, 'POST'],
      [`/v1/audit-groups/${group}/undo`, { reason: 'csrf probe' }, 'POST'],
      ['/v1/segments/csrf-segment', { description: 'csrf probe' }, 'PATCH'],
      ['/v1/segments/csrf-segment/refresh', {}, 'POST'],
      ['/v1/sinks', { name: 'csrf', mapping: 'hubspot', connection_id: group }, 'POST'],
      [`/v1/sinks/${group}`, { name: 'csrf probe' }, 'PATCH'],
      [`/v1/sinks/${group}/verify`, {}, 'POST'],
      [`/v1/sinks/${group}/backfill`, {}, 'POST'],
      [`/v1/sinks/${group}/test`, { member_id: group }, 'POST'],
      [`/v1/sinks/${group}/delete`, {}, 'POST'],
    ] as const) {
      const call = (origin?: string | null) =>
        h.request(path, {
          ...post(body),
          method,
          cookies: owner,
          token: null,
          ...(origin === undefined ? {} : { origin }),
        });
      const forged = await call('https://evil.example');
      expect(forged.status, path).toBe(403);
      expect(((await forged.json()) as { error: { message: string } }).error.message).toMatch(
        /cross-site/i,
      );
      // A sibling subdomain, which `SameSite=Lax` does not stop.
      expect((await call('https://blog.ocmgr.test')).status, path).toBe(403);
      // And the 403 is the origin rather than the route or the role: the same
      // owner, from the app itself, gets past this check.
      expect((await call()).status, path).not.toBe(403);
    }
  });

  it('lets a cookie read across origins, and lets a key write without one', async () => {
    /*
     * Two things the check must *not* break. A GET changes nothing, so refusing
     * one would break every browser that follows a link to this instance. And a
     * key is not ambient: `curl` sends no `Origin` and no `Sec-Fetch-Site`, so
     * requiring either would break token-authenticated integrations.
     */
    const read = await h.request('/v1/stats', {
      cookies: owner,
      token: null,
      origin: 'https://evil.example',
    });
    expect(read.status).toBe(200);

    const written = await h.request('/v1/tags', {
      ...post({ name: `key-no-origin-${Date.now()}` }),
      origin: null,
    });
    expect(written.status, await written.clone().text()).toBeLessThan(300);
  });

  it('a write by a person is attributed to the person, not to “the API”', async () => {
    const context = (await h.json('/auth/context', { cookies: owner, token: null })) as {
      user: { id: string };
    };
    const created = await h.request('/v1/tags', {
      ...post({ name: `attributed-${Date.now()}` }),
      cookies: owner,
      token: null,
    });
    expect(created.status, await created.clone().text()).toBeLessThan(300);
    const rows = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select({ type: schema.tags.createdByType, id: schema.tags.createdById }).from(schema.tags),
    );
    /*
     * The actor tuple is what answers "who did this" months later. With a key
     * it says `api` and names the key; with a session it has to say `user` and
     * name the person, or every decision a signed-in reviewer makes is filed
     * under the credential the browser happened to use.
     */
    expect(rows.some((r) => r.type === 'user' && r.id === context.user.id)).toBe(true);
  });
});
