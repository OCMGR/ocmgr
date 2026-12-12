/**
 * `GET /v1/review?unmask=emails`.
 *
 * The queue masks addresses by default — `j***@acme.io` — which is the right
 * default for an agent, an export and anything unattended. It is the wrong
 * answer for the person deciding the pair: "are these the same human" is often
 * exactly the question of whether two addresses are one mailbox, and two masked
 * addresses that both render `j***@acme.io` cannot answer it.
 *
 * So the parameter exists, it is off unless asked for, and the scope that opens
 * it is `write` rather than `read`: a caller that may *decide* the item may see
 * what it is deciding on. A read-only key asking is refused rather than served
 * masked rows, because quietly returning something other than what was asked
 * for is how a reviewer comes to trust a comparison they never made.
 */
import { schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

interface Queue {
  items: {
    a: { emails: string[]; avatarUrl?: string };
    b: { emails: string[]; avatarUrl?: string };
    evidence: string[];
    signals: { evidence: string[] }[];
  }[];
}

describe.skipIf(databaseUrl() === null)('GET /v1/review?unmask=emails', () => {
  let h: ApiHarness;

  beforeAll(async () => {
    h = await apiHarness({ auth: true });
    // Two accounts of the same person, whose addresses differ in exactly the
    // way a mask hides: `grace.hopper@` and `ghopper@` both render `g***@navy`.
    const a = (await h.json(
      '/community/v1/source/21/user',
      post({
        id: 'u-a',
        fullName: 'Grace Hopper',
        email: 'grace.hopper@navy.mil',
        avatarUrl: 'https://example.test/grace-a.png',
      }),
    )) as { identityId: string };
    const b = (await h.json(
      '/community/v1/source/21/user',
      post({
        id: 'u-b',
        fullName: 'Grace Hopper',
        email: 'ghopper@navy.mil',
        avatarUrl: 'https://example.test/grace-b.png',
      }),
    )) as { identityId: string };
    const [aId, bId] = [a.identityId, b.identityId].sort() as [string, string];
    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.insert(schema.reviewItems).values({
        aIdentityId: aId,
        bIdentityId: bId,
        score: 0.88,
        logit: 2,
        breakdown: {
          tier: 'probabilistic',
          prior: 0,
          logit: 2,
          anchors: [],
          signals: [
            {
              signal: 'email',
              variant: 'domain',
              outcome: 'agree',
              rawWeight: 1,
              weight: 1,
              anchor: false,
              evidence: ['grace.hopper@navy.mil vs ghopper@navy.mil'],
            },
          ],
        },
        evidence: ['email: grace.hopper@navy.mil vs ghopper@navy.mil'],
      }),
    );
  });
  afterAll(async () => {
    await h?.close();
  });

  it('masks by default, in the cards, the evidence and the signals alike', async () => {
    const queue = (await h.json('/v1/review')) as Queue;
    const item = queue.items[0];
    expect(item, 'the seeded pair is in the queue').toBeDefined();
    const everything = JSON.stringify(item);
    expect(everything).not.toContain('grace.hopper@navy.mil');
    expect(everything).not.toContain('ghopper@navy.mil');
    expect(item?.a.emails.concat(item.b.emails).every((e) => e.includes('***'))).toBe(true);
  });

  it('keeps addresses masked for a viewer session and refuses reveal', async () => {
    if (!h.signIn) throw new Error('Auth fixture unavailable');
    const cookies = await h.signIn('viewer@example.com', { role: 'viewer' });
    const headers = { cookie: cookies.join('; ') };
    const response = await h.request('/v1/review', { token: null, headers });
    expect(response.status).toBe(200);
    const queue = (await response.json()) as Queue;
    const item = queue.items[0];
    expect(item).toBeDefined();
    expect(JSON.stringify(queue)).not.toContain('grace.hopper@navy.mil');
    expect(item?.a.emails.concat(item.b.emails).every((e) => e.includes('***'))).toBe(true);
    expect((await h.request('/v1/review?unmask=emails', { token: null, headers })).status).toBe(
      403,
    );
  });

  it('returns whole addresses to a key that may decide the pair', async () => {
    const queue = (await h.json('/v1/review?unmask=emails')) as Queue;
    const item = queue.items[0];
    const addresses = [...(item?.a.emails ?? []), ...(item?.b.emails ?? [])];
    expect(addresses).toContain('grace.hopper@navy.mil');
    expect(addresses).toContain('ghopper@navy.mil');
    // Not only the cards: the evidence lines and the per-signal evidence are
    // where the two addresses are actually compared.
    expect(item?.evidence.join(' ')).toContain('grace.hopper@navy.mil');
    expect(item?.signals[0]?.evidence.join(' ')).toContain('ghopper@navy.mil');
    expect(JSON.stringify(item)).not.toContain('***');
  });

  it('refuses a read-only key rather than serving it masked rows', async () => {
    const res = await h.request('/v1/review?unmask=emails', { token: h.readToken });
    expect(res.status, await res.clone().text()).toBe(403);
    expect((await res.json()) as { error: { code: string } }).toMatchObject({
      error: { code: 'FORBIDDEN' },
    });
    // …and the same key reads the masked queue perfectly well.
    const masked = await h.request('/v1/review', { token: h.readToken });
    expect(masked.status).toBe(200);
  });

  /*
   * The avatar is evidence on this queue and on no other read. It is a URL on
   * the source's own host, and nothing here fetches it: the API hands over the
   * string, and the review pane is where somebody's own browser asks for it.
   * Masking has no opinion — a profile picture is not a way to reach anybody —
   * so it is on the card either way.
   */
  it('carries each side’s avatar URL, masked or not', async () => {
    for (const path of ['/v1/review', '/v1/review?unmask=emails']) {
      const item = ((await h.json(path)) as Queue).items[0];
      // The pair's sides are ordered by identity id, not by the order they
      // were pushed, so this is about both sides carrying one.
      expect([item?.a.avatarUrl, item?.b.avatarUrl].sort(), path).toEqual([
        'https://example.test/grace-a.png',
        'https://example.test/grace-b.png',
      ]);
    }
  });

  it('is the only value it takes', async () => {
    const res = await h.request('/v1/review?unmask=everything');
    expect(res.status, await res.clone().text()).toBe(400);
  });
});
