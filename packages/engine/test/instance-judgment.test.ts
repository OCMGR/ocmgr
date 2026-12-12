import { schema } from '@ocmgr/db';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { getJudgmentUsage, judgmentProviderFor, reserveJudgmentCall } from '../src/judgment.js';
import { setWorkspaceSettings } from '../src/team.js';
import { getUsage } from '../src/usage.js';

describe.skipIf(databaseUrl() === null)('instance judgment provider', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());
  afterEach(() => vi.unstubAllEnvs());
  it('requires the instance key for both purposes on a default workspace', async () => {
    const ws = await seedWorkspace(t.system);
    const fetcher = vi.fn();
    for (const purpose of ['match', 'tone'] as const) {
      expect(
        await t.db.tenant(ws, (tx) =>
          judgmentProviderFor(tx, { env: {}, fetch: fetcher }, purpose),
        ),
      ).toBeNull();
      const resolved = await t.db.tenant(ws, (tx) =>
        judgmentProviderFor(tx, { env: { TYPESAFE_API_KEY: 'stub-key' }, fetch: fetcher }, purpose),
      );
      expect(resolved).toMatchObject({ id: 'jev', capCalls: 20000 });
      expect(
        await t.db.tenant(ws, (tx) =>
          judgmentProviderFor(
            tx,
            {
              env: { TYPESAFE_API_KEY: 'stub-key', OCMGR_JUDGMENT_CAP_CALLS: '0' },
              fetch: fetcher,
            },
            purpose,
          ),
        ),
      ).toBeNull();
    }
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('opts out of both purposes, audits changes, then resumes on every workspace', async () => {
    vi.stubEnv('TYPESAFE_API_KEY', 'stub-key');
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ models: [] }));
    for (let i = 0; i < 2; i++) {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, (tx) => setWorkspaceSettings(tx, { judgmentEnabled: false }));
      for (const purpose of ['match', 'tone'] as const) {
        expect(
          await t.db.tenant(ws, (tx) => judgmentProviderFor(tx, { fetch: fetcher }, purpose)),
        ).toBeNull();
      }
      expect(fetcher).not.toHaveBeenCalled();
      await t.db.tenant(ws, (tx) => setWorkspaceSettings(tx, { judgmentEnabled: true }));
      for (const purpose of ['match', 'tone'] as const) {
        expect(
          await t.db.tenant(ws, (tx) => judgmentProviderFor(tx, { fetch: fetcher }, purpose)),
        ).toMatchObject({ id: 'jev', capCalls: 20000 });
      }
      const audit = await t.db.tenant(ws, (tx) => tx.select().from(schema.auditEvents));
      expect(
        audit
          .filter((r) => r.action === 'settings.judgment')
          .map((r) => [r.before, r.after])
          .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
      ).toEqual([
        [{ enabled: false }, { enabled: true }],
        [{ enabled: true }, { enabled: false }],
      ]);
    }
  });

  it('reserves the instance cap separately per purpose and reports zero honestly', async () => {
    vi.stubEnv('TYPESAFE_API_KEY', 'stub-key');
    const ws = await seedWorkspace(t.system);
    for (const purpose of ['match', 'tone'] as const) {
      await t.db.tenant(ws, async (tx) => {
        const resolved = await judgmentProviderFor(tx, {}, purpose);
        expect(resolved?.capCalls).toBe(20000);
        if (!resolved) throw new Error('missing provider');
        expect(await reserveJudgmentCall(tx, 'jev', resolved.capCalls, new Date(), purpose)).toBe(
          true,
        );
      });
    }
    const rows = await t.db.tenant(ws, (tx) => tx.select().from(schema.judgmentUsage));
    expect(rows.map((r) => [r.purpose, r.cap, r.calls]).sort()).toEqual([
      ['match', 20000, 1],
      ['tone', 20000, 1],
    ]);
    vi.stubEnv('OCMGR_JUDGMENT_CAP_CALLS', '1');
    for (const purpose of ['match', 'tone'] as const) {
      expect(
        await t.db.tenant(ws, (tx) => reserveJudgmentCall(tx, 'jev', 20000, new Date(), purpose)),
      ).toBe(false);
    }
    vi.stubEnv('OCMGR_JUDGMENT_CAP_CALLS', '0');
    expect(await t.db.tenant(ws, (tx) => getJudgmentUsage(tx))).toMatchObject({
      cap: 0,
      remaining: 0,
      calls: 1,
      hasKey: true,
    });
    const usage = await t.db.tenant(ws, (tx) => getUsage(tx));
    expect(usage.judgment.calls).toBe(1);
    expect(usage.tone.calls).toBe(1);
    expect(usage.months[0]?.estimated_billable_events).toBeNull();
  });
});
