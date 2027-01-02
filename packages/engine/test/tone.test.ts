import { randomBytes } from 'node:crypto';
import { genericConnector } from '@ocmgr/connector-generic';
import type { Connector, MessagePoster } from '@ocmgr/core';
import { createDb, schema, type TenantDb } from '@ocmgr/db';
import { createFakeJudgment, JudgmentError } from '@ocmgr/judgment';
import { createVault } from '@ocmgr/vault';
import { eq } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { activityToCsv, exportActivityPages } from '../src/activity-export.js';
import { runBackfill } from '../src/backfill.js';
import { classifyError } from '../src/errors.js';
import { processInbound, pushSourceData } from '../src/inbound.js';
import { ingest } from '../src/ingest.js';
import { reserveJudgmentCall } from '../src/judgment.js';
import { activityTotals, listActivity, listBusyThreads } from '../src/query.js';
import { redactMember } from '../src/redact.js';
import { createRoutingRule, deliver, evaluateActivity } from '../src/routing.js';
import { addToSegment, createSegment } from '../src/segments.js';
import { setWorkspaceSettings } from '../src/team.js';
import { runTonePass } from '../src/tone.js';
import { EvaluateToneInput, evaluateTone, parseToneLabels } from '../src/tone-eval.js';
import { type ToneEvent, ToneState, toneQuestion, toneState } from '../src/tone-state.js';
import { ToneSummaryInput, toneSummary } from '../src/tone-summary.js';

// A missing explicit fetch seam must fail locally, never contact a vendor.
vi.mock('@ocmgr/egress', async (original) => ({
  ...(await original<typeof import('@ocmgr/egress')>()),
  policyFetch: async () => {
    throw new Error('Tests require an explicit HTTP stub');
  },
}));

const at = '2026-09-24T12:00:00.000Z';
const fake = () => ({
  id: 'fake' as const,
  capCalls: 100,
  provider: createFakeJudgment({ env: { OCMGR_JUDGMENT_FAKE: '1' } }),
});

describe.skipIf(databaseUrl() === null)('thread tone after commit', () => {
  let t: TestDatabase;
  let oldKeys: string | undefined;
  beforeAll(async () => {
    oldKeys = process.env.OCMGR_MASTER_KEYS;
    process.env.OCMGR_MASTER_KEYS = `tone:${randomBytes(32).toString('base64')}`;
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    if (oldKeys === undefined) delete process.env.OCMGR_MASTER_KEYS;
    else process.env.OCMGR_MASTER_KEYS = oldKeys;
  });
  async function page(body = randomBytes(40).toString('hex'), team = false) {
    const ws = await seedWorkspace(t.system);
    let events: ToneEvent[] = [];
    const result = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'slack');
      const ingestRunId = await seedIngestRun(tx, connectionId);
      if (team) await setWorkspaceSettings(tx, { teamDomains: ['staff.example'] });
      return ingest(tx, {
        connectionId,
        ingestRunId,
        fragments: team
          ? [
              {
                source: 'slack',
                connectionId,
                externalId: 'U1',
                field: 'email',
                value: 'staff@staff.example',
                verified: true,
                observedAt: at,
                ingestRunId,
              },
            ]
          : [],
        activities: [
          {
            source: 'slack',
            connectionId,
            externalId: 'msg:C1:1',
            identityExternalId: 'U1',
            type: 'message',
            occurredAt: at,
            payload: { channel: 'C1' },
            body,
          },
        ],
        onToneEvents: (value) => {
          events = value;
        },
      });
    });
    return { ws, events, result };
  }

  it.each([
    '+44\u00a020\u00a07946\u00a00958',
    '+44\u202f20\u202f7946\u202f0958',
    '＋４４．２０．７９４６．０９５８',
  ])('removes Unicode-formatted phone contacts before provider transport: %s', async (phone) => {
    const p = await page(`This release broke my deploy; call ${phone} if you can help.`);
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const request = JSON.parse(String(init?.body));
      return Response.json({
        model: 'jev-1.13.0',
        answers: Object.fromEntries(
          Object.keys(request.questions).map((id) => [
            id,
            {
              type: 'choice',
              choice: 'neutral',
              probabilities: { neutral: 1, positive: 0, negative: 0, mixed: 0 },
              confidence: 1,
            },
          ]),
        ),
      });
    });
    try {
      vi.stubEnv('TYPESAFE_API_KEY', 'stub-key');
      await t.db.tenant(p.ws, (tx) => setWorkspaceSettings(tx, { judgmentEnabled: true }));
      await runTonePass(t.db, p.ws, p.events, { providerOptions: { fetch: fetcher } });
      expect(fetcher).toHaveBeenCalledTimes(1);
      const request = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body));
      expect(JSON.stringify(request.state)).not.toContain(phone);
      expect(JSON.stringify(request.state)).toContain('[contact removed]');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('uses the instance key and default allowance; opt-out sends nothing and re-enabling resumes', async () => {
    const p = await page('This is a sufficiently long message to judge.');
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      // The activity is already committed when the provider sees it.
      expect(
        (await t.db.tenant(p.ws, (tx) => tx.select().from(schema.activityEvents))).length,
      ).toBeGreaterThan(0);
      const request = JSON.parse(String(init?.body));
      expect(JSON.stringify(request.state)).toContain('sufficiently long message');
      return Response.json({
        model: 'jev-1.13.0',
        answers: Object.fromEntries(
          Object.keys(request.questions).map((id) => [
            id,
            {
              type: 'choice',
              choice: 'neutral',
              probabilities: { neutral: 1, positive: 0, negative: 0, mixed: 0 },
              confidence: 1,
            },
          ]),
        ),
      });
    });

    try {
      vi.stubEnv('TYPESAFE_API_KEY', 'stub-key');
      await t.db.tenant(p.ws, (tx) => setWorkspaceSettings(tx, { judgmentEnabled: false }));
      await runTonePass(t.db, p.ws, p.events, { providerOptions: { fetch: fetcher } });
      expect(fetcher).not.toHaveBeenCalled();
      await t.db.tenant(p.ws, (tx) => setWorkspaceSettings(tx, { judgmentEnabled: true }));
      await runTonePass(t.db, p.ws, p.events, { providerOptions: { fetch: fetcher } });
      expect(fetcher).toHaveBeenCalledTimes(1);
      const usage = await t.db.tenant(p.ws, (tx) => tx.select().from(schema.judgmentUsage));
      expect(usage).toMatchObject([{ purpose: 'tone', calls: 1, cap: 20000 }]);
      expect(await t.db.tenant(p.ws, (tx) => tx.select().from(schema.activityTone))).toMatchObject([
        { label: 'neutral' },
      ]);
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });
  it.each(['backfill', 'inbound'] as const)(
    '%s commits its page before a hanging provider runs',
    async (path) => {
      const ws = await seedWorkspace(t.system);
      const connectionId = await t.db.tenant(ws, (tx) => seedConnection(tx, 'generic'));
      const body = randomBytes(40).toString('hex');
      const p = fake();
      let release!: () => void;
      let started!: () => void;
      const began = new Promise<void>((resolve) => {
        started = resolve;
      });
      const hanging = new Promise<void>((resolve) => {
        release = resolve;
      });
      const ask = p.provider.ask.bind(p.provider);
      p.provider.ask = async (state, questions) => {
        started();
        await hanging;
        return ask(state, questions);
      };
      const connector = {
        ...genericConnector,
        backfill: async () => ({
          fragments: [],
          activities: [
            {
              source: 'generic' as const,
              connectionId,
              externalId: 'commit-proof',
              identityExternalId: 'author',
              type: 'message',
              occurredAt: new Date().toISOString(),
              payload: {},
              body,
            },
          ],
          nextCursor: null,
          done: true,
          stats: {},
        }),
      };
      const receipt =
        path === 'inbound'
          ? await t.db.tenant(ws, (tx) =>
              pushSourceData(tx, {
                id: connectionId,
                payload: {
                  activities: [
                    {
                      id: 'commit-proof',
                      userId: 'author',
                      type: 'message',
                      occurredAt: new Date().toISOString(),
                      text: body,
                    },
                  ],
                },
              }),
            )
          : undefined;
      const running = receipt
        ? processInbound(t.db, ws, receipt.inbound_event_id, undefined, undefined, undefined, p)
        : runBackfill(t.db, ws, connectionId, connector, {}, { toneProvider: p });
      try {
        await Promise.race([
          began,
          running.then(() => {
            throw new Error('provider was not called');
          }),
        ]);
        const visible = await t.db.tenant(ws, async (tx) => ({
          events: await tx.select().from(schema.activityEvents),
          runs: await tx.select().from(schema.ingestRuns),
          receipts: await tx.select().from(schema.inboundEvents),
        }));
        expect(visible.events).toHaveLength(1);
        expect(visible.runs).toHaveLength(1);
        if (receipt) expect(visible.receipts[0]?.effects?.activityIds).toHaveLength(1);
      } finally {
        release();
        await running;
      }
      expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.activityTone))).toHaveLength(1);
    },
  );

  it('sends the strict event state, after the page is visible, and reuses its keyed hash', async () => {
    const { ws, events, result } = await page();
    const p = fake();
    let release!: () => void;
    let started!: () => void;
    const began = new Promise<void>((resolve) => {
      started = resolve;
    });
    const hanging = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ask = p.provider.ask.bind(p.provider);
    p.provider.ask = async (state, questions) => {
      started();
      await hanging;
      return ask(state, questions);
    };
    const running = runTonePass(t.db, ws, events, { provider: p });
    await began;
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.activityEvents))).toHaveLength(1);
    expect(result.activityEvents).toBe(1);
    // A separate pool uses another session, as another worker process would.
    let duplicateCalls = 0;
    const duplicate = fake();
    duplicate.provider.ask = async () => {
      duplicateCalls += 1;
      throw new Error('unexpected duplicate');
    };
    const otherProcess = new pg.Pool({ connectionString: t.url, max: 4 });
    try {
      await runTonePass(createDb(otherProcess), ws, events, { provider: duplicate });
    } finally {
      await otherProcess.end();
    }
    expect(duplicateCalls).toBe(0);
    release();
    await running;
    await runTonePass(t.db, ws, events, { provider: p });
    const rows = await t.db.tenant(ws, (tx) => tx.select().from(schema.activityTone));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.textHash).toMatch(/^[a-f0-9]{64}$/);
    const usage = await t.db.tenant(ws, (tx) => tx.select().from(schema.judgmentUsage));
    expect(usage.map((u) => ({ calls: u.calls, purpose: u.purpose }))).toEqual([
      { calls: 1, purpose: 'tone' },
    ]);
    const state = toneState(events[0] as ToneEvent);
    expect(Object.keys(state ?? {}).sort()).toEqual(['body', 'is_root', 'source', 'type']);
    expect(ToneState.safeParse({ ...state, author: 'private' }).success).toBe(false);
  });
  it('filters one member’s events by tone in lists, totals, threads and exports, since a label describes an event', async () => {
    const { ws, events } = await page();
    await runTonePass(t.db, ws, events, { provider: fake() });
    await t.db.tenant(ws, (tx) => tx.update(schema.activityTone).set({ label: 'negative' }));
    const member = await t.db.tenant(ws, async (tx) => (await tx.select().from(schema.members))[0]);
    if (!member) throw new Error('missing member');
    const negative = { memberId: member.id, tone: ['negative'] as const };
    const positive = { memberId: member.id, tone: ['positive'] as const };
    const read = (options: typeof negative | typeof positive) =>
      t.db.tenant(ws, async (tx) => ({
        list: (await listActivity(tx, options)).events.length,
        totals: (await activityTotals(tx, options)).total,
        threads: (await listBusyThreads(tx, options)).threads.length,
      }));
    expect(await read(negative)).toEqual({ list: 1, totals: 1, threads: 1 });
    expect(await read(positive)).toEqual({ list: 0, totals: 0, threads: 0 });
    let exported = 0;
    for await (const pageOfEvents of exportActivityPages((fn) => t.db.tenant(ws, fn), negative))
      exported += pageOfEvents.length;
    expect(exported).toBe(1);
  });

  it('returns event labels, filters, exports and latest thread tone consistently', async () => {
    const { ws, events } = await page();
    await runTonePass(t.db, ws, events, { provider: fake() });
    const result = await t.db.tenant(ws, async (tx) => ({
      activity: await listActivity(tx),
      busy: await listBusyThreads(tx),
    }));
    const tone = result.activity.events[0]?.tone;
    expect(tone).not.toBeNull();
    expect(result.busy.threads[0]?.tone).toBe(tone?.label);
    expect(result.busy.threads[0]?.negative).toBe(tone?.label === 'negative' ? 1 : 0);
    const filtered = await t.db.tenant(ws, (tx) => listActivity(tx, { tone: ['negative'] }));
    expect(filtered.events.length).toBe(tone?.label === 'negative' ? 1 : 0);
    expect(activityToCsv(result.activity.events).includes(tone?.label ?? 'unjudged')).toBe(true);
  });
  it('gives a member-scoped thread read the same tone as the workspace read, not unjudged', async () => {
    const { ws, events } = await page();
    await runTonePass(t.db, ws, events, { provider: fake() });
    await t.db.tenant(ws, async (tx) => {
      await tx.update(schema.activityTone).set({ label: 'negative' });
      const [member] = await tx.select().from(schema.members);
      if (!member) throw new Error('missing member');
      const all = await listBusyThreads(tx);
      expect(all.threads[0]).toMatchObject({ tone: 'negative', negative: 1 });
      const scoped = await listBusyThreads(tx, { memberId: member.id });
      expect(scoped.threads).toHaveLength(1);
      expect(scoped.threads[0]).toMatchObject({ tone: 'negative', negative: 1 });
    });
  });
  it('resolves negative reply titles from visible roots and thread facts without counting unjudged roots', async () => {
    const { ws } = await page();
    await t.db.tenant(ws, async (tx) => {
      const [author] = await tx.select().from(schema.identities);
      if (!author) throw new Error('missing test author');
      const { connectionId } = author;
      const segment = await createSegment(tx, { name: 'Support' });
      await addToSegment(tx, { segment: segment.id, memberIds: [author.memberId] });
      const expected = new Map<string, string | null>();
      for (const [channel, root, title, expectedTitle] of [
        ['C2', undefined, undefined, 'Fact title'],
        ['C3', 'Root title', '\t\u00a0', 'Root title'],
        ['C4', 'Root title', 12, 'Root title'],
        ['C5', 'Root title', 'Reply title', 'Reply title'],
        ['C6', '\t\u00a0', undefined, null],
      ] as const) {
        const threadRef = `slack:${channel}:1`;
        const event = { connectionId, identityId: author.id, type: 'message', threadRef };
        if (root === undefined)
          await tx.insert(schema.threadFacts).values({
            connectionId,
            threadRef,
            title: 'Fact title',
            origin: 'slack',
            source: 'tightknit',
            postedAt: new Date(at),
            rootIdentityId: author.id,
          });
        else
          await tx.insert(schema.activityEvents).values({
            ...event,
            externalId: `msg:${channel}:1`,
            occurredAt: new Date(Date.parse(at) - 1000),
            payload: { title: root },
          });
        const [reply] = await tx
          .insert(schema.activityEvents)
          .values({
            ...event,
            externalId: `msg:${channel}:2`,
            occurredAt: new Date(at),
            payload: { title },
          })
          .returning();
        if (!reply) throw new Error('missing reply');
        await tx.insert(schema.activityTone).values({
          activityEventId: reply.id,
          threadRef,
          label: 'negative',
          probability: 0.95,
          confidence: 0.95,
          provider: 'fake',
          model: 'fixture',
          requestedModel: 'fixture',
          textHash: reply.id,
        });
        expected.set(threadRef, expectedTitle);
      }
      const report = await toneSummary(tx, { segment: segment.id }, new Date(at));
      expect(report.threads).toBe(expected.size);
      expect(new Map(report.negative_threads.map((t) => [t.thread_ref, t.title]))).toEqual(
        expected,
      );
    });
  });

  it('lists negative conversations by their latest reply, under their latest title', async () => {
    const { ws } = await page();
    await t.db.tenant(ws, async (tx) => {
      const [author] = await tx.select().from(schema.identities);
      if (!author) throw new Error('missing test author');
      const { connectionId } = author;
      const segment = await createSegment(tx, { name: 'Support' });
      await addToSegment(tx, { segment: segment.id, memberIds: [author.memberId] });
      const hours = (n: number) => new Date(Date.parse(at) - n * 3_600_000);
      // The first conversation began first and was written in last.
      for (const [channel, n, title] of [
        ['C7', 9, 'Old title'],
        ['C7', 1, 'New title'],
        ['C8', 5, 'Middle'],
        ['C9', 3, 'Later'],
        // One more than the list holds: the oldest is the one to leave out.
        ...Array.from({ length: 98 }, (_, older) => [`D${older}`, 10 + older, `Older ${older}`]),
      ] as [string, number, string][]) {
        const threadRef = `slack:${channel}:1`;
        const [event] = await tx
          .insert(schema.activityEvents)
          .values({
            connectionId,
            identityId: author.id,
            type: 'message',
            threadRef,
            externalId: `msg:${channel}:${n}`,
            occurredAt: hours(n),
            payload: { title },
          })
          .returning();
        if (!event) throw new Error('missing event');
        await tx.insert(schema.activityTone).values({
          activityEventId: event.id,
          threadRef,
          label: 'negative',
          probability: 0.95,
          confidence: 0.95,
          provider: 'fake',
          model: 'fixture',
          requestedModel: 'fixture',
          textHash: event.id,
        });
      }
      const report = await toneSummary(tx, { segment: segment.id }, new Date(at));
      const shown = report.negative_threads.map((thread) => [
        thread.title,
        Date.parse(thread.last_seen),
      ]);
      expect(shown).toHaveLength(100);
      expect(shown.slice(0, 3)).toEqual([
        ['New title', hours(1).getTime()],
        ['Later', hours(3).getTime()],
        ['Middle', hours(5).getTime()],
      ]);
      expect(shown.at(-1)?.[0]).toBe('Older 96');
    });
  });

  it('summarises only surviving conversations in exactly one scope', async () => {
    const { ws, events } = await page();
    await runTonePass(t.db, ws, events, { provider: fake() });
    const { segment, member } = await t.db.tenant(ws, async (tx) => {
      const segment = await createSegment(tx, { name: 'Support' });
      const [identity] = await tx.select().from(schema.identities);
      if (!identity) throw new Error('missing test identity');
      const member = identity.memberId;
      await addToSegment(tx, { segment: segment.id, memberIds: [member] });
      const report = await toneSummary(tx, { segment: segment.id }, new Date(at));
      const activity = await listActivity(tx);
      expect(report.threads).toBe(1);
      const label = activity.events[0]?.tone?.label;
      if (!label) throw new Error('missing test tone');
      expect(report.by_label[label]).toBe(1);
      expect(report.unclear).toBe(0);
      const [organisation] = await tx
        .insert(schema.organisations)
        .values({
          key: 'domain:example.test',
          name: 'Example',
          kind: 'email_domain',
          domain: 'example.test',
        })
        .returning();
      if (!organisation) throw new Error('missing test organisation');
      await tx
        .insert(schema.organisationMembers)
        .values({ organisationId: organisation.id, memberId: member });
      expect(await toneSummary(tx, { organisation: organisation.id }, new Date(at))).toEqual(
        report,
      );

      expect(report.negative_threads.length).toBe(label === 'negative' ? 1 : 0);
      return { segment, member };
    });
    expect(ToneSummaryInput.safeParse({ segment: segment.id, organisation: 'acme' }).success).toBe(
      false,
    );
    expect(ToneSummaryInput.safeParse({}).success).toBe(false);
    await redactMember(t.db, ws, { memberId: member, reason: 'erasure', actor: { type: 'user' } });
    const report = await t.db.tenant(ws, (tx) =>
      toneSummary(tx, { segment: segment.id }, new Date(at)),
    );
    expect(report.threads).toBe(0);
  });
  it('re-evaluates only tone rules and creates one delivery when judged twice', async () => {
    const { ws, events } = await page();
    const p = fake();
    const ask = p.provider.ask.bind(p.provider);
    p.provider.ask = async (state, questions) => {
      const result = await ask(state, questions);
      for (const answer of Object.values(result.answers))
        if (answer.type === 'choice') answer.choice = 'negative';
      return result;
    };
    const { ruleId, destination } = await t.db.tenant(ws, async (tx) => {
      const dest = await seedConnection(tx, 'slack');
      await tx.update(schema.connections).set({ createdAt: new Date('2020-01-01') });
      const common = {
        source: 'slack' as const,
        destinationConnectionId: dest,
        destinationChannelId: 'C1',
        now: new Date('2020-01-01'),
        checkDestination: async () => ({
          connector: 'slack',
          scopes: ['chat:write'],
          hasChatWrite: true,
          hasImWrite: false,
          joinChannels: false,
        }),
      };
      await createRoutingRule(tx, { ...common, name: 'Ordinary' });
      const rule = await createRoutingRule(tx, {
        ...common,
        name: 'Negative',
        filter: { tone: ['negative'] },
      });
      return { ruleId: rule.id, destination: dest };
    });
    const onWritten = async (ids: string[]) => {
      for (const id of ids)
        await t.db.tenant(ws, (tx) => evaluateActivity(tx, id, { toneWritten: true }));
    };
    await runTonePass(t.db, ws, events, { provider: p, onWritten });
    await runTonePass(t.db, ws, events, { provider: p, onWritten });
    await onWritten(events.map((e) => e.eventId));
    const deliveries = await t.db.tenant(ws, (tx) => tx.select().from(schema.deliveries));
    expect(deliveries.map((d) => d.ruleId)).toEqual([ruleId]);
    const deliveryId = deliveries[0]?.id;
    if (!deliveryId) throw new Error('missing test delivery');
    let posts = 0;
    const poster: MessagePoster = {
      post: async (post) => {
        posts++;
        const serialized = JSON.stringify(post);
        expect(serialized.includes(events[0]?.body.slice(0, 12) ?? 'missing')).toBe(false);
        return { channelId: 'C1', ts: '1.1' };
      },
      update: async () => {},
    };
    await deliver(t.db, ws, deliveryId, { connectionId: destination, poster });
    await deliver(t.db, ws, deliveryId, { connectionId: destination, poster });
    expect(posts).toBe(1);
  });
  it('separates submitted questions, missing answers and source skips', async () => {
    const { ws } = await page();
    const { connection, labels } = await t.db.tenant(ws, async (tx) => {
      const [first] = await tx.select().from(schema.activityEvents);
      if (!first) throw new Error('missing test event');
      const others = await tx
        .insert(schema.activityEvents)
        .values(
          ['second', 'short', 'absent'].map((externalId) => ({
            connectionId: first.connectionId,
            identityId: first.identityId,
            externalId,
            type: 'message',
            occurredAt: first.occurredAt,
            payload: {},
          })),
        )
        .returning();
      return {
        connection: first.connectionId,
        labels: [first, ...others].map((e) => ({ event_id: e.id, label: 'neutral' as const })),
      };
    });
    const connector = {
      name: 'slack',
      setup: { inputs: [] },
      configSchema: z.object({}),
      readActivityBodies: async (_ctx: unknown, selected: { externalId: string }[]) =>
        new Map(
          selected
            .filter((e) => e.externalId !== 'absent')
            .map((e) => [
              e.externalId,
              e.externalId === 'short' ? 'ok' : 'This is an ordinary message in the channel.',
            ]),
        ),
    } as unknown as Connector;
    const provider = fake();
    const ask = provider.provider.ask.bind(provider.provider);
    vi.spyOn(provider.provider, 'ask')
      .mockImplementationOnce((state, questions) => ask(state, questions.slice(0, 1)))
      .mockRejectedValueOnce(new JudgmentError('http', 503))
      .mockImplementationOnce(async (state, questions) => ({
        ...(await ask(state, questions)),
        model: 'jev-latest',
      }));
    const evaluate = () =>
      evaluateTone(
        t.db,
        ws,
        { connection, labels },
        {
          connectorFor: () => connector,
          provider,
        },
      );
    const partial = await evaluate();
    expect(partial).toMatchObject({ calls: 1, asked: 2, answered: 1, skipped: 3 });
    expect(partial.skipReasons.map((r) => r.reason.split(':')[0])).toEqual([
      'missing_answer',
      'unsupported_state',
      'body_unavailable',
    ]);
    const failed = await evaluate();
    expect(failed).toMatchObject({ calls: 1, asked: 2, answered: 0, skipped: 4 });
    expect(failed.skipReasons.map((r) => r.event_id)).toEqual(labels.map((l) => l.event_id));
    expect(failed.skipReasons.map((r) => r.reason.split(':')[0])).toEqual([
      'provider_failed',
      'provider_failed',
      'unsupported_state',
      'body_unavailable',
    ]);
    const invalid = await evaluate();
    expect(invalid).toMatchObject({ asked: 2, answered: 0, skipped: 4 });
    expect(invalid.skipReasons.filter((r) => r.reason.startsWith('invalid_answer:'))).toHaveLength(
      2,
    );
  });

  it('evaluates only labelled source events without storing answers, and dry-run contacts nobody', async () => {
    const { ws, events } = await page();
    const [activity] = await t.db.tenant(ws, (tx) => tx.select().from(schema.activityEvents));
    if (!activity) throw new Error('missing test event');
    const input = {
      connection: activity.connectionId,
      labels: [{ event_id: activity.id, label: 'neutral' as const }],
    };
    const dry = await evaluateTone(
      t.db,
      ws,
      { ...input, dryRun: true },
      {
        connectorFor: () => {
          throw new Error('dry-run contacted source');
        },
      },
    );
    expect(dry.events).toEqual(input.labels);
    expect(dry.calls).toBe(0);
    expect(dry.skipReasons).toEqual([
      { event_id: activity.id, reason: expect.stringMatching(/^(dry_run|unsupported_source):/) },
    ]);
    const body = randomBytes(50).toString('hex');
    let reads = 0;
    const connector = {
      name: 'slack',
      setup: { inputs: [] },
      configSchema: z.object({}),
      readActivityBodies: async (_ctx: unknown, selected: { externalId: string }[]) => {
        expect(selected.map((e) => e.externalId)).toEqual([activity.externalId]);
        reads += 1;
        return new Map([[activity.externalId, body]]);
      },
    } as unknown as Connector;
    const evaluated = await evaluateTone(t.db, ws, input, {
      connectorFor: () => connector,
      provider: fake(),
    });
    expect(reads).toBe(1);
    expect(evaluated.answered).toBe(1);
    expect(evaluated.calls).toBe(1);
    expect(evaluated.models).toHaveLength(1);
    expect(JSON.stringify(evaluated).includes(body.slice(0, 12))).toBe(false);
    expect(evaluated.truncation).toMatchObject({
      states: 1,
      overLimit: 0,
      bodyLimit: 4000,
      bodiesAtLimit: 0,
    });
    // A body that reaches the transient bound is counted.
    const long = `${randomBytes(3000).toString('hex')}`;
    const cut = await evaluateTone(t.db, ws, input, {
      connectorFor: () =>
        ({
          ...connector,
          readActivityBodies: async () => new Map([[activity.externalId, long]]),
        }) as unknown as Connector,
      provider: fake(),
    });
    expect(cut.truncation).toMatchObject({ states: 1, overLimit: 0, bodiesAtLimit: 1 });
    // The fake spends no budget: a cap of one call does not silence the
    // second run, and no usage row is kept for it.
    for (let run = 0; run < 2; run += 1) {
      const again = await evaluateTone(t.db, ws, input, {
        connectorFor: () => connector,
        provider: { ...fake(), capCalls: 1 },
      });
      expect(again.answered).toBe(1);
    }
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.judgmentUsage))).toHaveLength(0);
    expect(JSON.stringify(cut).includes(long.slice(0, 12))).toBe(false);
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.activityTone))).toHaveLength(0);
    expect(parseToneLabels(`event_id,label\n${events[0]?.eventId},negative`)).toEqual([
      { event_id: activity.id, label: 'negative' },
    ]);
    expect(() => parseToneLabels(`event_id,label,body\n${activity.id},negative,private`)).toThrow(
      'Invalid tone labels',
    );
  });
  it.each([true, false])(
    'uses canonical event IDs in tone evaluation (dryRun=%s)',
    async (dryRun) => {
      const { ws } = await page();
      const [activity] = await t.db.tenant(ws, (tx) => tx.select().from(schema.activityEvents));
      if (!activity) throw new Error('missing test event');
      const connector = {
        name: 'slack',
        setup: { inputs: [] },
        configSchema: z.object({}),
        readActivityBodies: async () => new Map([[activity.externalId, 'A labelled tone sample']]),
      } as unknown as Connector;
      const runtime = {
        connectorFor: () => {
          if (dryRun) throw new Error('dry-run contacted source');
          return connector;
        },
        provider: fake(),
      };
      const input = {
        connection: activity.connectionId,
        labels: [{ event_id: activity.id, label: 'neutral' as const }],
        dryRun,
      };
      const canonical = await evaluateTone(t.db, ws, input, runtime);
      const uppercase = await evaluateTone(
        t.db,
        ws,
        {
          ...input,
          labels: [{ label: 'neutral', event_id: activity.id.toUpperCase() }],
        },
        runtime,
      );
      expect(uppercase).toEqual(canonical);
      expect(uppercase.events).toEqual(input.labels);
      if (!dryRun) {
        expect(uppercase.answered).toBe(1);
        expect(uppercase.per_label.reduce((total, row) => total + row.support, 0)).toBe(1);
      }
    },
  );
  it('refuses conflicting tone labels with equivalent UUID spellings', () => {
    const id = 'abcdefab-1234-4123-8123-abcdefabcdef';
    expect(() =>
      EvaluateToneInput.parse({
        connection: id,
        labels: [
          { event_id: id, label: 'positive' },
          { event_id: id.toUpperCase(), label: 'negative' },
        ],
      }),
    ).toThrow('Duplicate event IDs');
    expect(() =>
      parseToneLabels(`event_id,label\n${id},positive\n${id.toUpperCase()},negative`),
    ).toThrow('Invalid tone labels');
  });
  it.each([
    Object.assign(new Error('database unavailable'), { code: '08006' }),
    new Error('connect ECONNREFUSED'),
  ])(
    'preserves reservation database failures during explicit tone evaluation: %s',
    async (failure) => {
      const { ws } = await page();
      const [activity] = await t.db.tenant(ws, (tx) => tx.select().from(schema.activityEvents));
      if (!activity) throw new Error('missing test event');
      let sourceRead = false;
      const db: TenantDb = {
        ...t.db,
        tenant: (workspaceId, fn) => {
          if (sourceRead) return Promise.reject(failure);
          return t.db.tenant(workspaceId, fn);
        },
      };
      const connector = {
        name: 'slack',
        setup: { inputs: [] },
        configSchema: z.object({}),
        readActivityBodies: async () => {
          sourceRead = true;
          return new Map([[activity.externalId, randomBytes(40).toString('hex')]]);
        },
      } as unknown as Connector;
      const error = await evaluateTone(
        db,
        ws,
        {
          connection: activity.connectionId,
          labels: [{ event_id: activity.id, label: 'neutral' }],
        },
        { connectorFor: () => connector, provider: { ...fake(), id: 'jev' } },
      ).catch((error: unknown) => error);
      expect(error).toBe(failure);
      expect(classifyError(error).code).toBe('DATABASE');
    },
  );
  it('sanitizes provider errors during explicit tone evaluation', async () => {
    const { ws } = await page();
    const [activity] = await t.db.tenant(ws, (tx) => tx.select().from(schema.activityEvents));
    if (!activity) throw new Error('missing test event');
    const provider = fake();
    provider.provider.ask = async () => {
      throw new Error('private body and provider credentials');
    };
    const connector = {
      name: 'slack',
      setup: { inputs: [] },
      configSchema: z.object({}),
      readActivityBodies: async () =>
        new Map([[activity.externalId, randomBytes(40).toString('hex')]]),
    } as unknown as Connector;
    await expect(
      evaluateTone(
        t.db,
        ws,
        {
          connection: activity.connectionId,
          labels: [{ event_id: activity.id, label: 'neutral' }],
        },
        { connectorFor: () => connector, provider },
      ),
    ).rejects.toThrow('Tone evaluation provider failed');
  });
  it('silences provider errors without changing ingest counts or writing a tone row', async () => {
    const { ws, events, result } = await page();
    const p = fake();
    p.provider.ask = async () => {
      throw new Error('provider failed');
    };
    await runTonePass(t.db, ws, events, { provider: p });
    expect(result.activityEvents).toBe(1);
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.activityTone))).toHaveLength(0);
  });
  it('skips short messages, staff, off and unknown allowances', async () => {
    for (const [body, team] of [
      ['123456789012', false],
      [randomBytes(40).toString('hex'), true],
    ] as const) {
      const { ws, events } = await page(body, team);
      const p = fake();
      p.provider.ask = async () => {
        throw new Error('must not be called');
      };
      await runTonePass(t.db, ws, events, { provider: p });
      expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.judgmentUsage))).toHaveLength(0);
    }
    const { ws, events } = await page();
    await runTonePass(t.db, ws, events);
    await runTonePass(t.db, ws, events, { provider: { ...fake(), capCalls: Number.NaN } });
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.judgmentUsage))).toHaveLength(0);
  });
  it('spends one final call under a row lock, with independent purposes', async () => {
    const ws = await seedWorkspace(t.system);
    const reserve = (purpose: 'tone' | 'match') =>
      t.db.tenant(ws, (tx) => reserveJudgmentCall(tx, 'fake', 1, new Date(at), purpose));
    expect((await Promise.all([reserve('tone'), reserve('tone')])).filter(Boolean)).toHaveLength(1);
    expect(await reserve('match')).toBe(true);
  });
  it('counts a fifteen-event batch as one call and stops at the separate cap', async () => {
    const ws = await seedWorkspace(t.system);
    let events: ToneEvent[] = [];
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'slack');
      const ingestRunId = await seedIngestRun(tx, connectionId);
      await ingest(tx, {
        connectionId,
        ingestRunId,
        fragments: [],
        activities: Array.from({ length: 20 }, (_, n) => ({
          source: 'slack' as const,
          connectionId,
          ingestRunId,
          externalId: `msg:C1:${n}`,
          identityExternalId: `U${n}`,
          type: 'message',
          occurredAt: at,
          payload: { channel: 'C1' },
          body: randomBytes(40).toString('hex'),
        })),
        onToneEvents: (value) => {
          events = value;
        },
      });
    });
    await runTonePass(t.db, ws, events, { provider: { ...fake(), capCalls: 1 } });
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.activityTone))).toHaveLength(15);
    const [usage] = await t.db.tenant(ws, (tx) => tx.select().from(schema.judgmentUsage));
    expect(usage?.calls).toBe(1);
    expect(usage?.purpose).toBe('tone');
  });
  it('keys the digest per workspace and isolates tone rows', async () => {
    const a = await page();
    const b = await page();
    const digest = (ws: string) =>
      t.db.tenant(ws, async (tx) =>
        (await createVault().forWorkspace(tx)).digest('thread-tone', 'shared input'),
      );
    expect(await digest(a.ws)).not.toBe(await digest(b.ws));
    await runTonePass(t.db, a.ws, a.events, { provider: fake() });
    expect(await t.db.tenant(b.ws, (tx) => tx.select().from(schema.activityTone))).toHaveLength(0);
  });
  it('discards an answer whose author is erased while the provider is in flight', async () => {
    const { ws, events } = await page();
    const p = fake();
    let release!: () => void;
    let started!: () => void;
    const began = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ask = p.provider.ask.bind(p.provider);
    p.provider.ask = async (state, questions) => {
      started();
      await gate;
      return ask(state, questions);
    };
    const running = runTonePass(t.db, ws, events, { provider: p });
    await began;
    const [identity] = await t.db.tenant(ws, (tx) => tx.select().from(schema.identities));
    if (!identity) throw new Error('missing test identity');
    await redactMember(t.db, ws, {
      memberId: identity.memberId,
      reason: 'in-flight erasure',
      actor: { type: 'user' },
    });
    release();
    await running;
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.activityTone))).toHaveLength(0);
  });
  it('erases labels and hashes and refuses to restore an in-flight answer', async () => {
    const { ws, events } = await page();
    await runTonePass(t.db, ws, events, { provider: fake() });
    const [identity] = await t.db.tenant(ws, (tx) => tx.select().from(schema.identities));
    await redactMember(t.db, ws, {
      memberId: identity?.memberId as string,
      reason: 'erasure test',
      actor: { type: 'user' },
    });
    const [row] = await t.db.tenant(ws, (tx) => tx.select().from(schema.activityTone));
    expect([row?.label, row?.probability, row?.confidence, row?.textHash]).toEqual([
      null,
      null,
      null,
      null,
    ]);
    expect(row?.redactedAt).not.toBeNull();
    await runTonePass(t.db, ws, events, { provider: fake() });
    await expect(
      t.db.tenant(ws, (tx) =>
        tx
          .update(schema.activityTone)
          .set({ redactedAt: null })
          .where(eq(schema.activityTone.activityEventId, events[0]?.eventId as string)),
      ),
    ).rejects.toThrow();
  });
});

describe('the tone question judges the body, not the title', () => {
  it('says so in its instructions and names sadness as negative', () => {
    const q = toneQuestion();
    expect(q.type).toBe('choice');
    expect(q.instructions).toMatch(/body of event/);
    expect(q.instructions).toMatch(/title is the conversation/);
    if (q.type === 'choice') {
      expect(q.criteria.negative).toMatch(/sadness/);
      expect(q.criteria.mixed).toMatch(/body itself/);
    }
  });
});
