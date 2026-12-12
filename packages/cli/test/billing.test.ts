/**
 * `ocmgr billing status`, and the nightly reconcile (ADR 0018).
 *
 * The reconcile is the half worth testing here rather than anywhere else,
 * because its whole point is a *pull*: it asks Polar what exists and writes
 * that down, so a webhook that was never delivered stops mattering by morning.
 * The Polar in this suite is a recording of three answers; nothing opens a
 * socket and nothing holds a token.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { BillingPolar, PolarLike } from '@ocmgr/auth';
import { type BillingWriter, createBillingWriter, readPlan } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { subscriptionObject, usageProduct } from '../../auth/test/polar-webhook.js';
import {
  databaseUrl,
  freshDatabase,
  seedBillingChild,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { reconcileBilling } from '../src/billing.js';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const BIN = join(ROOT, 'packages', 'cli', 'dist', 'bin.js');
const DAY = 24 * 60 * 60 * 1000;

const config: BillingPolar = {
  mode: 'polar',
  accessToken: 'polar_at_test',
  webhookSecret: 'secret',
  productStarter: 'prod_test',
  productPro: 'prod_pro',
  server: 'sandbox',
};

/** Answers `subscriptions.list` from a fixed list, one page at a time. */
function recordedPolar(items: Record<string, unknown>[]): {
  client: PolarLike;
  requests: Record<string, unknown>[];
} {
  const requests: Record<string, unknown>[] = [];
  return {
    requests,
    client: {
      products: { get: async ({ id }) => usageProduct(id) },
      checkouts: { create: async () => ({ url: 'unused' }) },
      customerSessions: { create: async () => ({ customerPortalUrl: 'unused' }) },
      subscriptions: {
        list: async (request) => {
          requests.push(request);
          const page = Number(request.page ?? 1);
          return { result: { items: (page === 1 ? items : []) as never[] } };
        },
      },
    },
  };
}

function cli(args: string[], env: Record<string, string | undefined>) {
  const r = spawnSync(process.execPath, [BIN, ...args, '--json'], {
    encoding: 'utf8',
    env: { ...process.env, OCMGR_WORKSPACE: undefined, DATABASE_URL: undefined, ...env },
  });
  if (r.status !== 0) throw new Error(`exit ${r.status} for ${args.join(' ')}:\n${r.stderr}`);
  return JSON.parse(r.stdout) as Record<string, unknown>;
}

describe.skipIf(databaseUrl() === null)('billing at a terminal', () => {
  let t: TestDatabase;
  let ws: string;
  let env: Record<string, string>;

  beforeAll(async () => {
    expect(existsSync(BIN)).toBe(true);
    t = await freshDatabase();
    ws = await seedWorkspace(t.system, `billing-${Date.now()}`);
    env = { DATABASE_URL: t.url, OCMGR_WORKSPACE: ws };
  });
  afterAll(async () => {
    await t?.close();
  });

  it('says billing is off, and that nothing is gated, on a self-host instance', () => {
    const status = cli(['billing', 'status'], env) as {
      mode: string;
      plan: { status: string };
      gate: { enforced: boolean; writes: boolean };
    };
    expect(status.mode).toBe('off');
    // The columns are still reported, and the gate is reported as absent —
    // "canceled and nothing enforcing it" is a different fact from "canceled".
    expect(status.plan.status).toBe('none');
    expect(status.gate).toEqual({ enforced: false, writes: true, state: 'open' });
  });

  it('reports the plan and the gate together when billing is on', async () => {
    await createBillingWriter(t.pool).writePlan(ws, {
      status: 'canceled',
      endsAt: new Date(Date.now() - 90 * DAY),
      customerId: 'cus_gone',
      subscriptionId: 'sub_gone',
    });
    const status = cli(['billing', 'status'], {
      ...env,
      OCMGR_BILLING: 'polar',
      POLAR_ACCESS_TOKEN: 'polar_at_test',
      POLAR_WEBHOOK_SECRET: 'secret',
      POLAR_PRODUCT_STARTER: 'prod_ocmgr',
      POLAR_PRODUCT_PRO: 'prod_pro',
      POLAR_SERVER: 'sandbox',
    }) as {
      mode: string;
      plan: { status: string; customerId: string };
      gate: { enforced: boolean; writes: boolean; state: string };
    };
    expect(status.mode).toBe('polar');
    expect(status.plan).toMatchObject({ status: 'canceled', customerId: 'cus_gone' });
    expect(status.gate).toMatchObject({ enforced: true, writes: false, state: 'locked' });
  });

  it('reconciles what Polar believes, including a workspace no webhook ever reached', async () => {
    // The plan above says `canceled`; Polar says the subscription is live. The
    // vendor is the source of truth, and this is the lost-webhook case.
    const periodEnd = new Date(Date.now() + 30 * DAY);
    const polar = recordedPolar([
      subscriptionObject({
        workspaceId: ws,
        status: 'active',
        subscriptionId: 'sub_live',
        customerId: 'cus_live',
        currentPeriodEnd: periodEnd,
      }),
      // A customer belonging to nobody here: another instance's sandbox, or an
      // install that was deleted. Counted, and not an error.
      subscriptionObject({ workspaceId: null, subscriptionId: 'sub_stranger' }),
    ]);

    const report = await reconcileBilling({
      config,
      client: polar.client,
      writer: createBillingWriter(t.pool, { mode: 'polar' }),
    });
    expect(report).toEqual({ seen: 2, written: 1, unknown: 1 });
    // Filtered to our one product, so another product in the same Polar
    // organisation cannot subscribe somebody to ocmgr.
    expect(polar.requests[0]).toMatchObject({ productId: ['prod_test', 'prod_pro'] });

    const plan = await t.db.tenant(ws, (tx) => readPlan(tx));
    expect(plan.status).toBe('active');
    expect(plan.tier).toBe('starter');
    expect(plan.includedEvents).toBe(100);
    expect(plan.subscriptionId).toBe('sub_live');
    expect(plan.customerId).toBe('cus_live');
    expect(plan.endsAt?.toISOString()).toBe(periodEnd.toISOString());
  });

  it('reconciles a Pro switch and its current meter credit', async () => {
    const workspaceId = await seedWorkspace(t.system);
    const polar = recordedPolar([
      subscriptionObject({ workspaceId, productId: 'prod_pro', status: 'active' }),
    ]);
    polar.client.products.get = async ({ id }) => usageProduct(id, 321);
    await reconcileBilling({
      config,
      client: polar.client,
      writer: createBillingWriter(t.pool, { mode: 'polar' }),
    });
    expect(await t.db.tenant(workspaceId, (tx) => readPlan(tx))).toMatchObject({
      tier: 'pro',
      includedEvents: 321,
    });
  });

  it('writes no ledger row, because a reconcile is not a delivery', async () => {
    const { rows } = await t.superuser.query<{ n: string }>(
      'select count(*) as n from polar_events',
    );
    expect(rows[0]?.n).toBe('0');
  });
});

describe.skipIf(databaseUrl() === null)('billing family reconciliation', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('mirrors to children, ignores child answers, and heals without another subscription update', async () => {
    const parent = await seedWorkspace(t.system);
    const child = await seedBillingChild(t, parent);
    const messages: string[] = [];
    const writer = createBillingWriter(t.pool, { mode: 'polar', log: (m) => messages.push(m) });
    const polar = recordedPolar([
      subscriptionObject({ workspaceId: parent, status: 'active' }),
      subscriptionObject({ workspaceId: child, status: 'canceled' }),
    ]);
    expect(await reconcileBilling({ config, client: polar.client, writer })).toEqual({
      seen: 2,
      written: 1,
      unknown: 1,
    });
    expect(await t.db.tenant(child, readPlan)).toMatchObject({
      status: 'active',
      includedEvents: 100,
      customerId: null,
      subscriptionId: null,
    });
    expect(messages).toEqual([expect.stringContaining('child workspace ignored')]);
    const late = await seedBillingChild(t, parent);
    expect((await t.db.tenant(late, readPlan)).status).toBe('none');
    await reconcileBilling({ config, client: recordedPolar([]).client, writer });
    expect(await t.db.tenant(late, readPlan)).toMatchObject({
      status: 'active',
      includedEvents: 100,
      customerId: null,
      subscriptionId: null,
    });
  });
});

it('heals stored families before a failed Polar request', async () => {
  const calls: string[] = [];
  const { client } = recordedPolar([]);
  client.subscriptions.list = async () => {
    calls.push('polar');
    throw new Error('Polar unavailable');
  };
  const writer: BillingWriter = {
    mirrorFamilies: async () => {
      calls.push('mirror');
    },
    writePlan: async () => true,
    applyPolarEvent: async () => ({ applied: true }),
  };
  await expect(reconcileBilling({ config, client, writer })).rejects.toThrow('Polar unavailable');
  expect(calls).toEqual(['mirror', 'polar']);
});
