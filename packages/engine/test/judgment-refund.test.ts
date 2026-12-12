/**
 * A judgment call the provider never answered gives its unit of the monthly
 * cap back.
 *
 * Transport failures and 5xx responses are refunded under the same row lock
 * the reservation took, once per call and never below zero, and the refund is
 * counted where an operator reads usage. Anything the provider answered — a
 * 2xx, a 4xx — keeps its charge. Both purposes, `match` and `tone`, share the
 * rule and keep separate rows.
 */
import { schema } from '@ocmgr/db';
import { askBatched, createJev, type JudgmentSubject, pairQuestion } from '@ocmgr/judgment';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  getJudgmentUsage,
  judgmentCallBudget,
  refundJudgmentCall,
  reserveJudgmentCall,
} from '../src/judgment.js';
import { setWorkspaceSettings } from '../src/team.js';

const now = new Date('2026-10-01T12:00:00.000Z');
const subjects = (n: number): JudgmentSubject[] =>
  Array.from({ length: n }, (_, i) => ({
    id: `p${i}`,
    subject: { a: { source: 'slack' }, b: { source: 'github' } },
    question: pairQuestion(`p${i}`),
  }));
const answered = (questions: Record<string, unknown>) =>
  Response.json({
    model: 'jev-1.13.0',
    answers: Object.fromEntries(
      Object.keys(questions).map((id) => [id, { type: 'noul', noul: 0.8 }]),
    ),
    usage: { input_tokens: 1, output_tokens: 1 },
  });

describe.skipIf(databaseUrl() === null)('judgment cap refunds', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_JUDGMENT_CAP_CALLS', '10');
    t = await freshDatabase();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await t?.close();
  });

  async function workspace(): Promise<string> {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, (tx) =>
      setWorkspaceSettings(tx, {
        judgmentEnabled: true,
      }),
    );
    return ws;
  }

  async function usage(ws: string, purpose: 'match' | 'tone') {
    const rows = await t.db.tenant(ws, (tx) => tx.select().from(schema.judgmentUsage));
    const row = rows.find((r) => r.purpose === purpose);
    return { calls: row?.calls ?? 0, refunded: row?.refunded ?? 0 };
  }

  /** One call through the real adapter, against a fetch that does `respond`. */
  async function oneCall(
    ws: string,
    respond: typeof fetch,
    purpose: 'match' | 'tone' = 'match',
  ): Promise<void> {
    const provider = createJev('k', { fetch: respond, attempts: 1, timeoutMs: 200 });
    await askBatched(provider, subjects(3), {
      ...judgmentCallBudget(t.db, ws, { id: 'jev', capCalls: 10 }, now, purpose),
    });
  }

  it.each(['match', 'tone'] as const)('refunds a transport failure (%s)', async (purpose) => {
    const ws = await workspace();
    await oneCall(
      ws,
      async () => {
        throw new TypeError('fetch failed');
      },
      purpose,
    );
    expect(await usage(ws, purpose)).toEqual({ calls: 0, refunded: 1 });
    const other = purpose === 'match' ? 'tone' : 'match';
    expect(await usage(ws, other)).toEqual({ calls: 0, refunded: 0 });
  });

  it.each(['match', 'tone'] as const)('refunds a 503 (%s)', async (purpose) => {
    const ws = await workspace();
    await oneCall(ws, async () => Response.json({ error: 'down' }, { status: 503 }), purpose);
    expect(await usage(ws, purpose)).toEqual({ calls: 0, refunded: 1 });
    // The operator reads it beside the count.
    const view = await t.db.tenant(ws, (tx) => getJudgmentUsage(tx, now, purpose));
    expect(view).toMatchObject({ calls: 0, refunded: 1, remaining: 10 });
  });

  it('keeps the charge on a 200', async () => {
    const ws = await workspace();
    await oneCall(ws, async (_url, init) =>
      answered(
        (JSON.parse(String(init?.body)) as { questions: Record<string, unknown> }).questions,
      ),
    );
    expect(await usage(ws, 'match')).toEqual({ calls: 1, refunded: 0 });
  });

  it('keeps the charge on a 400', async () => {
    const ws = await workspace();
    await oneCall(ws, async () => Response.json({ error: 'bad' }, { status: 400 }));
    expect(await usage(ws, 'match')).toEqual({ calls: 1, refunded: 0 });
  });

  it('cannot refund one call twice, or below zero', async () => {
    const ws = await workspace();
    const budget = judgmentCallBudget(t.db, ws, { id: 'jev', capCalls: 10 }, now);
    expect(await budget.reserve()).toBe(true);
    await budget.refund();
    await budget.refund();
    expect(await usage(ws, 'match')).toEqual({ calls: 0, refunded: 1 });
    // The row-level refund on its own: nothing spent, nothing to give back.
    expect(await t.db.tenant(ws, (tx) => refundJudgmentCall(tx, 'jev', now))).toBe(false);
    expect(await usage(ws, 'match')).toEqual({ calls: 0, refunded: 1 });
    // A refund for a call the cap refused changes nothing either.
    const capped = judgmentCallBudget(t.db, ws, { id: 'jev', capCalls: 0 }, now);
    expect(await capped.reserve()).toBe(false);
    await capped.refund();
    expect(await usage(ws, 'match')).toEqual({ calls: 0, refunded: 1 });
  });

  it('still enforces the cap, on the units actually spent', async () => {
    const ws = await workspace();
    const reserve = () => t.db.tenant(ws, (tx) => reserveJudgmentCall(tx, 'jev', 1, now));
    expect((await Promise.all([reserve(), reserve()])).filter(Boolean)).toHaveLength(1);
    expect(await reserve()).toBe(false);
    // A failed call's unit back makes room for exactly one more.
    expect(await t.db.tenant(ws, (tx) => refundJudgmentCall(tx, 'jev', now))).toBe(true);
    expect((await Promise.all([reserve(), reserve()])).filter(Boolean)).toHaveLength(1);
    expect(await usage(ws, 'match')).toEqual({ calls: 1, refunded: 1 });
  });

  it('refunds into the month the call was reserved in', async () => {
    const ws = await workspace();
    const budget = judgmentCallBudget(t.db, ws, { id: 'jev', capCalls: 10 }, now);
    await budget.reserve();
    await budget.refund();
    const rows = await t.db.tenant(ws, (tx) => tx.select().from(schema.judgmentUsage));
    expect(rows.map((r) => [r.month, r.calls, r.refunded])).toEqual([['2026-10', 0, 1]]);
  });
});
