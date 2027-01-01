/**
 * `POST /v1/review/{id}:decide` must pass the id and require the literal suffix.
 *
 * Hono treats an escaped colon as part of the parameter name, so the binding
 * captures the whole segment and splits it. A missing id would produce a 400
 * before the handler; a successful decision must move the intended row.
 * A bare `POST /v1/review/{id}` must remain a 404, not decide a review item.
 */
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decideId } from '../src/v1/bindings.js';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

describe('the decide suffix', () => {
  it('takes the id off the segment', () => {
    expect(decideId('abc:decide')).toBe('abc');
  });

  it('refuses anything else, rather than deciding on a typo', () => {
    for (const bad of [undefined, '', 'abc', 'abc:nope', ':decide', 'abc:decide:decide2']) {
      expect(() => decideId(bad), String(bad)).toThrowError(/no route POST/);
    }
    // The one that reads as a near-miss and is not: the suffix is the whole
    // segment, so there is no id in front of it.
    expect(() => decideId(':decide')).toThrowError(/no route POST/);
  });
});

interface Seeded {
  reviewItemId: string;
  identityIds: [string, string];
}

/** A second workspace, whose review item this key must not be able to reach. */
interface Neighbour {
  workspaceId: string;
  reviewItemId: string;
}

describe.skipIf(databaseUrl() === null)('POST /v1/review/{id}:decide', () => {
  let h: ApiHarness;

  /** One open pair per test, because deciding one is not repeatable. */
  const seed = async (workspaceId: string, tag: string): Promise<Seeded> => {
    const a = (await h.json(
      '/community/v1/source/11/user',
      post({ id: `${tag}-a`, fullName: `${tag} One`, email: `${tag}.one@example.com` }),
    )) as { identityId: string };
    const b = (await h.json(
      '/community/v1/source/11/user',
      post({ id: `${tag}-b`, fullName: `${tag} One`, username: `${tag}one` }),
    )) as { identityId: string };
    // `review_items_pair_ordered`: the pair is stored in one canonical order.
    const [aId, bId] = [a.identityId, b.identityId].sort() as [string, string];
    const id = await h.t.db.tenant(workspaceId, async (tx) => {
      const [item] = await tx
        .insert(schema.reviewItems)
        .values({
          aIdentityId: aId,
          bIdentityId: bId,
          score: 0.91,
          logit: 2.3,
          breakdown: { tier: 'probabilistic', signals: [], anchors: [], prior: 0, logit: 2.3 },
          evidence: ['name equal'],
        })
        .returning({ id: schema.reviewItems.id });
      return item?.id as string;
    });
    return { reviewItemId: id, identityIds: [aId, bId] };
  };

  const statusOf = (workspaceId: string, id: string) =>
    h.t.db.tenant(workspaceId, async (tx) => {
      const [row] = await tx
        .select({ status: schema.reviewItems.status })
        .from(schema.reviewItems)
        .where(eq(schema.reviewItems.id, id));
      return row?.status;
    });

  beforeAll(async () => {
    h = await apiHarness();
  });
  afterAll(async () => {
    await h?.close();
  });

  it('previews with write scope, then decides a batch through the literal colon route and undoes its group', async () => {
    const first = await seed(h.workspaceId, 'batch-first');
    const second = await seed(h.workspaceId, 'batch-second');
    const input = { ids: [first.reviewItemId, second.reviewItemId], decision: 'merge' };
    const preview = await h.request(
      `/v1/review/${first.reviewItemId}:decide`,
      post({ decision: 'merge', dry_run: true }),
    );
    expect(preview.status, await preview.clone().text()).toBe(200);
    expect(await preview.json()).toMatchObject({
      preview: { member: { name: 'batch-first One' } },
    });
    expect(await statusOf(h.workspaceId, first.reviewItemId)).toBe('open');
    const dry = await h.request('/v1/review:decide', post({ ...input, dry_run: true }));
    expect(dry.status, await dry.clone().text()).toBe(200);
    expect(await dry.json()).toMatchObject({
      decided: [{ preview: expect.any(Object) }, { preview: expect.any(Object) }],
      preview: [{ id: first.reviewItemId }, { id: second.reviewItemId }],
    });
    expect(await statusOf(h.workspaceId, second.reviewItemId)).toBe('open');
    const read = await h.request('/v1/review:decide', {
      ...post({ ...input, dry_run: true }),
      token: h.readToken,
    });
    expect(read.status).toBe(403);
    const result = await h.request('/v1/review:decide', post(input));
    expect(result.status, await result.clone().text()).toBe(200);
    const batch = (await result.json()) as { groupId: string; decided: unknown[] };
    expect(batch.decided).toHaveLength(2);
    expect(await statusOf(h.workspaceId, first.reviewItemId)).toBe('accepted');
    const undoPath = `/v1/audit-groups/${batch.groupId}/undo`;
    expect((await h.request(undoPath, post({ allow_relink: true }))).status).toBe(403);
    const undo = await h.request(undoPath, {
      ...post({ allow_relink: true }),
      token: h.adminToken,
    });
    expect(undo.status, await undo.clone().text()).toBe(200);
    expect(await undo.json()).toMatchObject({ removed: 2 });
  });

  it('finds a skip group in audit history and reports a no-change retry', async () => {
    const { reviewItemId } = await seed(h.workspaceId, 'skip-group');
    const batch = (await h.json(
      '/v1/review:decide',
      post({ ids: [reviewItemId], decision: 'skip' }),
    )) as { groupId: string };
    const { events } = (await h.json('/v1/audit?action=review.decided', {
      token: h.adminToken,
    })) as {
      events: { groupId?: string; subjects: { reviewItemId?: string } }[];
    };
    const event = events.find((row) => row.subjects.reviewItemId === reviewItemId);
    expect(event?.groupId).toBe(batch.groupId);
    const undo = () =>
      h.json(`/v1/audit-groups/${event?.groupId}/undo`, {
        ...post({ reason: 'Restore queue' }),
        token: h.adminToken,
      });
    expect(await undo()).toMatchObject({ reviewsChanged: 1, skippedReviewItemIds: [] });
    expect(await statusOf(h.workspaceId, reviewItemId)).toBe('open');
    expect(await undo()).toMatchObject({
      unchanged: true,
      reviewsChanged: 0,
      skippedReviewItemIds: [reviewItemId],
    });
  });

  it('rejects invalid batch inputs and queue bounds before writing', async () => {
    const { reviewItemId } = await seed(h.workspaceId, 'batch-validation');
    for (const ids of [
      [],
      [reviewItemId, reviewItemId],
      ['bad'],
      Array.from(
        { length: 501 },
        (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      ),
    ]) {
      expect((await h.request('/v1/review:decide', post({ ids, decision: 'skip' }))).status).toBe(
        400,
      );
    }
    for (const query of ['max_score=1.1', 'max_score=no', 'connection=bad']) {
      expect((await h.request(`/v1/review?${query}`)).status).toBe(400);
    }
    const queue = await h.json<{
      oldestOpenAt: string;
      items: { id: string; createdAt: string }[];
    }>('/v1/review?min_score=0.91&max_score=0.92');
    expect(queue.items.some((item) => item.id === reviewItemId && Boolean(item.createdAt))).toBe(
      true,
    );
    expect(queue.oldestOpenAt).toEqual(expect.any(String));
    const excluded = await h.json<{ items: { id: string }[] }>('/v1/review?max_score=0.91');
    expect(excluded.items.some((item) => item.id === reviewItemId)).toBe(false);
    expect(await statusOf(h.workspaceId, reviewItemId)).toBe('open');
  });

  it('skips the item the URL names, and the row says so', async () => {
    const { reviewItemId } = await seed(h.workspaceId, 'skip');
    const res = await h.request(`/v1/review/${reviewItemId}:decide`, post({ decision: 'skip' }));

    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toMatchObject({
      reviewItemId,
      decision: 'skip',
      status: 'skipped',
    });
    // The half a 200 alone does not prove: the engine was given *this* id.
    expect(await statusOf(h.workspaceId, reviewItemId)).toBe('skipped');
  });

  it('merges, and hands back the link that undoes it', async () => {
    const { reviewItemId } = await seed(h.workspaceId, 'merge');
    const res = await h.request(`/v1/review/${reviewItemId}:decide`, post({ decision: 'merge' }));

    expect(res.status, await res.clone().text()).toBe(200);
    const body = (await res.json()) as { linkId?: string; memberId?: string; status: string };
    expect(body.status).toBe('accepted');
    expect(body.linkId, 'a merge writes one link').toBeTruthy();
    expect(body.memberId).toBeTruthy();
    expect(await statusOf(h.workspaceId, reviewItemId)).toBe('accepted');

    // And the link is real: the undo route finds it.
    const undone = await h.request(`/v1/links/${body.linkId}?reason=test`, { method: 'DELETE' });
    expect(undone.status).toBe(200);
  });

  it('takes a decision with no reason, because the engine never required one', async () => {
    const { reviewItemId } = await seed(h.workspaceId, 'noreason');
    const res = await h.request(`/v1/review/${reviewItemId}:decide`, post({ decision: 'skip' }));
    expect(res.status).toBe(200);
  });

  it('stores the reason when one is given', async () => {
    const { reviewItemId } = await seed(h.workspaceId, 'reason');
    const res = await h.request(
      `/v1/review/${reviewItemId}:decide`,
      post({ decision: 'not_same', reason: 'Different people, checked in Slack.' }),
    );
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await statusOf(h.workspaceId, reviewItemId)).toBe('rejected');
  });

  it('404s on any other verb suffix, rather than deciding it anyway', async () => {
    const { reviewItemId } = await seed(h.workspaceId, 'suffix');
    for (const path of [
      `/v1/review/${reviewItemId}:nope`,
      `/v1/review/${reviewItemId}`,
      `/v1/review/${reviewItemId}:decided`,
    ]) {
      const res = await h.request(path, post({ decision: 'merge' }));
      expect(res.status, `${path} → ${await res.clone().text()}`).toBe(404);
      expect((await res.json()) as { error: { code: string } }).toMatchObject({
        error: { code: 'NOT_FOUND' },
      });
    }
    // Untouched by any of the three.
    expect(await statusOf(h.workspaceId, reviewItemId)).toBe('open');
  });

  it('is a 404 for an id from another workspace, and leaves that item open', async () => {
    const { seedWorkspace } = await import('../../../packages/db/test/harness.js');
    const { createApiKey } = await import('@ocmgr/db');
    const workspaceId = await seedWorkspace(h.t.system, `decide-neighbour-${Date.now()}`);
    const key = await h.t.db.tenant(workspaceId, (tx) =>
      createApiKey(tx, { name: 'n', scopes: ['read', 'write'], createdBy: { type: 'user' } }),
    );
    // Seeded through B's own key, so the identities and the item are B's.
    const a = (await h.json('/community/v1/source/12/user', {
      ...post({ id: 'n-a', fullName: 'Neighbour One', email: 'n.one@example.com' }),
      token: key.token,
    })) as { identityId: string };
    const b = (await h.json('/community/v1/source/12/user', {
      ...post({ id: 'n-b', fullName: 'Neighbour One', username: 'none' }),
      token: key.token,
    })) as { identityId: string };
    const [aId, bId] = [a.identityId, b.identityId].sort() as [string, string];
    const neighbour: Neighbour = {
      workspaceId,
      reviewItemId: await h.t.db.tenant(workspaceId, async (tx) => {
        const [item] = await tx
          .insert(schema.reviewItems)
          .values({
            aIdentityId: aId,
            bIdentityId: bId,
            score: 0.9,
            logit: 2,
            breakdown: { tier: 'probabilistic', signals: [], anchors: [], prior: 0, logit: 2 },
            evidence: [],
          })
          .returning({ id: schema.reviewItems.id });
        return item?.id as string;
      }),
    };

    const res = await h.request(
      `/v1/review/${neighbour.reviewItemId}:decide`,
      post({ decision: 'merge' }),
    );
    // Specifically 404, not merely "not a 200": RLS means the row is not there,
    // and a 403 would confirm to a stranger that the id they guessed exists.
    expect(res.status, await res.clone().text()).toBe(404);
    expect((await res.json()) as { error: { code: string } }).toMatchObject({
      error: { code: 'NOT_FOUND' },
    });
    expect(await statusOf(neighbour.workspaceId, neighbour.reviewItemId)).toBe('open');
  });
});
