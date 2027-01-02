/**
 * Review queue export: pure rendering and masking without a database, then the
 * loader against Postgres on a seeded review item (same name + city on GitHub
 * and Slack → review band).
 */
import type { IdentityFragment, ObservationField } from '@ocmgr/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  describeActions,
  exportReviewHtml,
  ingest,
  loadReviewQueue,
  maskEmail,
  maskEmailsIn,
  matchIdentities,
  type ReviewQueueExport,
  rebuildKeys,
  refreshKeyCounts,
  renderReviewHtml,
} from '../src/index.js';
import { looksLikeEmail } from '../src/routing/member-card.js';

describe('email masking', () => {
  it('keeps the first character and the domain', () => {
    expect(maskEmail('john.doe@acme.io')).toBe('j***@acme.io');
    expect(maskEmail('12345+login@users.noreply.github.com')).toBe('1***@users.noreply.github.com');
    expect(maskEmail('not an email')).toBe('not an email');
  });
  it('masks every email in free text', () => {
    expect(maskEmailsIn('verified email alice@acme.io on slack:U1 and github:alice')).toBe(
      'verified email a***@acme.io on slack:U1 and github:alice',
    );
  });
  it.each([
    ['first.last+tag@sub.example.com; other%tag@acme.io', 'f***@sub.example.com; o***@acme.io'],
    ['<héllo@exämple.com>', '<h***@exämple.com>'],
    ['用户@例子.公司', '用***@例子.公司'],
    ['🙂hello@例子.公司', '🙂***@例子.公司'],
    ['grace@💩.la', 'g***@💩.la'],
    ['grace@例子。公司', 'g***@例子。公司'],
    ['grace@例子－测试.公司', 'g***@例子－测试.公司'],
    ['grace@l·l.cat', 'g***@l·l.cat'],
    ['grace@xn--fsqu00a.xn--55qx5d', 'g***@xn--fsqu00a.xn--55qx5d'],
    ['"grace hopper"@navy.mil', 'g***@navy.mil'],
    ['mailto:grace@例子.公司', 'mailto:g***@例子.公司'],
    ['g***@navy.mil', 'g***@navy.mil'],
    ['grace@.com grace@bad..com', 'grace@.com grace@bad..com'],
  ])('detects internationalised addresses and domain boundaries in %s', (text, masked) => {
    expect(maskEmailsIn(text)).toBe(masked);
    expect(maskEmailsIn(masked)).toBe(masked);
  });
  it('preserves routing address detection at token boundaries', () => {
    for (const text of [
      'first.last+tag@sub.example.com; other%tag@acme.io',
      '@@alice@acme.io@@bob@elsewhere.dev',
      'a@b.c@d.example',
      'a@b.com123 a@b.com. a@b..com a@.com a@..com',
      'alice@acme.io+tag@elsewhere.dev',
      'a@b.com/x@y.example',
      '\t<alice@acme.io>\nUnicode héllo@exämple.com',
      'a@b.c a@b. a@b.c1 a@b.c-d',
      `${'a'.repeat(8192)} @ ${'b.'.repeat(2048)}@host.example`,
    ]) {
      expect(looksLikeEmail(text)).toBe(/[^\s@]+@[^\s@]+\.[^\s@]+/.test(text));
    }
  });
  it('keeps long non-address evidence intact and finds a later address', () => {
    const label = 'a'.repeat(32768);
    expect(maskEmailsIn(label)).toBe(label);
    expect(looksLikeEmail(label)).toBe(false);
    expect(maskEmailsIn(`${label} alice@example.com`)).toBe(`${label} a***@example.com`);
    expect(looksLikeEmail(`${label} alice@example.com`)).toBe(true);
  });
});

describe('describeActions', () => {
  const a = { label: 'github:alice', memberId: 'aaaaaaaa-1', memberSize: 2, memberActivity: 9 };
  const b = { label: 'slack:U1', memberId: 'bbbbbbbb-1', memberSize: 1, memberActivity: 3 };
  it('explains merge, not-the-same and skip in terms of the actual mutations', () => {
    const d = describeActions(a, b, 0.71);
    expect(d.merge).toContain('github:alice ↔ slack:U1');
    expect(d.merge).toContain('aaaaaaaa survives (9 events vs 3)');
    expect(d.merge).toContain('member of 3');
    expect(d.notSame).toContain(
      'a negative assertion for every identity of aaaaaaaa × every identity of bbbbbbbb',
    );
    expect(d.skip).toContain('skipped_at_score = 0.71');
    expect(d.skip).toContain('≥ 0.81');
  });
  it('explains a skip at the real threshold, even when no score can reach it', () => {
    expect(describeActions(a, b, 0.828).skip).toContain('≥ 0.928');
    expect(describeActions(a, b, 0.9).skip).toContain('≥ 1');
    const long = describeActions(a, b, 0.7268462341987643).skip;
    expect(long).toContain('skipped_at_score = 0.7268.');
    expect(long).toContain('≥ 0.8269,');
    expect(describeActions(a, b, 0.901).skip).toContain('No possible re-score');
    expect(describeActions(a, b, 1).skip).not.toContain('≥ 1');
  });
  it('says so when both sides are already co-membered', () => {
    const d = describeActions(a, { ...b, memberId: a.memberId }, 0.7);
    expect(d.merge).toMatch(/Nothing to merge/);
    expect(d.notSame).toMatch(/split first/);
  });
});

describe('renderReviewHtml', () => {
  it('renders an empty queue and a populated one as self-contained documents', () => {
    const empty: ReviewQueueExport = {
      workspaceId: '00000000-0000-0000-0000-000000000000',
      generatedAt: '2026-09-06T00:00:00.000Z',
      oldestOpenAt: null,
      status: 'open',
      total: 0,
      limit: 500,
      items: [],
    };
    const html = renderReviewHtml(empty);
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toContain('No open review items');
    expect(html).not.toMatch(/https?:\/\/cdn|<link /);

    const card = (side: 'A' | 'B') => ({
      identityId: side,
      source: side === 'A' ? ('github' as const) : ('slack' as const),
      externalId: side === 'A' ? 'alice' : 'U1',
      label: side === 'A' ? 'github:alice' : 'slack:U1',
      memberId: `m-${side}`,
      memberSize: 1,
      memberActivity: 4,
      activity90d: 2,
      name: side === 'A' ? 'Alice <Example>' : 'Alice Example',
      emails: ['a***@acme.io'],
      profileRefs: ['https://github.com/alice', 'twitter:alice'],
      avatarUrl: 'https://avatars.example/1.png',
    });
    const populated: ReviewQueueExport = {
      ...empty,
      total: 1,
      items: [
        {
          id: 'r1',
          rank: 1,
          status: 'open',
          score: 0.7,
          logit: 0.85,
          priority: 1.2,
          activityValue: 1.7,
          tier: 'probabilistic',
          anchors: ['handle'],
          hardDisagree: false,
          forcedReview: [],
          gate: [],
          guards: [],
          evidence: ['name equal: alice example'],
          signals: [
            {
              signal: 'name',
              variant: 'equal',
              outcome: 'agree',
              rawWeight: 4,
              weight: 2.1,
              rarityN: 12,
              anchor: false,
              evidence: ['alice example'],
            },
            {
              signal: 'location',
              variant: 'city',
              outcome: 'disagree',
              rawWeight: -1,
              weight: -1,
              anchor: false,
              evidence: ['Leeds vs York'],
            },
          ],
          a: card('A'),
          b: card('B'),
          actions: describeActions(card('A'), card('B'), 0.7),
          createdAt: '2026-09-06T00:00:00.000Z',
          updatedAt: '2026-09-06T00:00:00.000Z',
        },
      ],
    };
    const full = renderReviewHtml(populated);
    const perfect = renderReviewHtml({
      ...populated,
      items: populated.items.map((item) => ({ ...item, score: 1 })),
    });
    expect(perfect).toContain('0.9–1.0: 1');
    expect(perfect).not.toContain('1.0–1.1');
    expect(full).toContain('Alice &lt;Example&gt;');
    expect(full).toContain('data-rank="1"');
    expect(full).toContain('raw 4.00, n=12');
    expect(full).toContain('href="https://github.com/alice"');
    expect(full).toContain('<code>twitter:alice</code>');
    expect(full).toContain('<kbd>J</kbd>');
    expect(full.match(/<article class="item"/g)).toHaveLength(1);
  });
});

const T0 = '2026-09-01T00:00:00.000Z';

describe.skipIf(databaseUrl() === null)('loadReviewQueue', () => {
  let t: TestDatabase;
  let ws: string;
  let gh: string;
  let sl: string;

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      gh = await seedConnection(tx, 'github');
      sl = await seedConnection(tx, 'slack');
      const ghRun = await seedIngestRun(tx, gh);
      const slRun = await seedIngestRun(tx, sl);
      const frag = (
        source: 'github' | 'slack',
        connectionId: string,
        externalId: string,
        field: ObservationField,
        value: string,
        ingestRunId: string,
        verified = false,
      ): IdentityFragment => ({
        source,
        connectionId,
        externalId,
        field,
        value,
        verified,
        observedAt: T0,
        ingestRunId,
      });
      await ingest(tx, {
        connectionId: gh,
        ingestRunId: ghRun,
        fragments: [
          frag('github', gh, '1003', 'handle', 'caroldanvers', ghRun),
          frag('github', gh, '1003', 'name', 'Carol Danvers', ghRun),
          frag('github', gh, '1003', 'location_city', 'Leeds', ghRun),
          frag('github', gh, '1003', 'commit_email', 'carol.d@corp.example', ghRun),
          frag('github', gh, '1003', 'profile_url', 'https://github.com/caroldanvers', ghRun),
          frag('github', gh, '1003', 'avatar_url', 'https://avatars.example/1003.png', ghRun),
        ],
        activities: [],
      });
      // An account id that is itself an address, as a Common Room export keyed
      // on `primary_email` produces: the card must mask it like the evidence.
      const U3 = 'primary_email:carol.danvers@x.io';
      await ingest(tx, {
        connectionId: sl,
        ingestRunId: slRun,
        fragments: [
          frag('slack', sl, U3, 'name', 'Carol Danvers', slRun),
          frag('slack', sl, U3, 'email', 'carol.danvers@x.io', slRun, true),
          frag('slack', sl, U3, 'location_city', 'Leeds', slRun),
          frag('slack', sl, U3, 'company', 'Marvel', slRun),
        ],
        activities: [90 * 86400000 - 60000, 90 * 86400000 + 60000, -86400000].map((age, index) => ({
          source: 'slack' as const,
          connectionId: sl,
          externalId: `msg:${index}`,
          identityExternalId: U3,
          type: 'message',
          occurredAt: new Date(Date.now() - age).toISOString(),
          payload: {},
          ingestRunId: slRun,
        })),
      });
      await rebuildKeys(tx, 'all');
      await refreshKeyCounts(tx);
      const report = await matchIdentities(tx, 'all');
      expect(report.review.created).toBe(1);
      expect(report.links.total).toBe(0);
    });
  });
  afterAll(async () => {
    await t?.close();
  });

  it('loads the open item with masked cards, signals and action notes', async () => {
    const q = await t.db.tenant(ws, (tx) => loadReviewQueue(tx, { limit: 10 }));
    expect(q.total).toBe(1);
    expect(q.items).toHaveLength(1);
    const item = q.items[0] as ReviewQueueExport['items'][number];
    expect(item.rank).toBe(1);
    expect(item.tier).toBe('probabilistic');
    expect(item.score).toBeGreaterThanOrEqual(0.6);
    expect(item.score).toBeLessThan(0.92);
    expect(item.activityValue).toBeCloseTo(1 + Math.log1p(1), 6);
    expect(item.priority).toBeCloseTo(item.score * item.activityValue, 6);
    const sides = [item.a, item.b].sort((x, y) => x.source.localeCompare(y.source));
    const [ghCard, slCard] = sides;
    expect(ghCard?.source).toBe('github');
    expect(ghCard?.handle).toBe('caroldanvers');
    expect(ghCard?.emails).toEqual(['c***@corp.example']);
    expect(ghCard?.profileRefs).toEqual(['https://github.com/caroldanvers']);
    expect(ghCard?.avatarUrl).toBe('https://avatars.example/1003.png');
    expect(ghCard?.location).toBe('Leeds');
    expect(ghCard?.memberSize).toBe(1);
    expect(slCard?.source).toBe('slack');
    expect(slCard?.name).toBe('Carol Danvers');
    expect(slCard?.emails).toEqual(['c***@x.io']);
    expect(slCard?.company).toBe('Marvel');
    expect(slCard?.externalId).toBe('primary_email:c***@x.io');
    expect(slCard?.label).toBe('slack:primary_email:c***@x.io');
    expect(slCard?.activity90d).toBe(1);
    const before = await t.db.tenant(ws, (tx) =>
      loadReviewQueue(tx, { now: new Date(Date.now() - 91 * 86400000) }),
    );
    const card = [before.items[0]?.a, before.items[0]?.b].find((side) => side?.source === 'slack');
    expect(card?.activity90d).toBe(0);
    expect(card?.memberActivity).toBe(3);
    expect(slCard?.memberActivity).toBe(3);
    const signalNames = item.signals.map((s) => `${s.signal}:${s.outcome}`);
    expect(signalNames).toContain('name:agree');
    expect(signalNames).toContain('location:agree');
    expect(item.signals.every((s) => s.outcome !== ('missing' as string))).toBe(true);
    expect(JSON.stringify(item)).not.toContain('carol.danvers@x.io');
    expect(JSON.stringify(item)).not.toContain('carol.d@corp.example');
    expect(item.actions.merge).toContain('member of 2');
    expect(item.actions.notSame).toContain('a negative assertion for every identity');
  });

  it('respects the limit and status filter, and renders through exportReviewHtml', async () => {
    const none = await t.db.tenant(ws, (tx) => loadReviewQueue(tx, { limit: 0 }));
    expect(none.total).toBe(1);
    expect(none.items).toHaveLength(0);
    const skipped = await t.db.tenant(ws, (tx) => loadReviewQueue(tx, { status: 'skipped' }));
    expect(skipped.total).toBe(0);
    const { html, queue } = await t.db.tenant(ws, (tx) => exportReviewHtml(tx));
    expect(queue.items).toHaveLength(1);
    expect(html).toContain('Carol Danvers');
    expect(html).toContain('c***@x.io');
    expect(html).not.toContain('carol.danvers@x.io');
    expect(html).toContain('1 of 1 open item shown');
  });
});
