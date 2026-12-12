import { randomBytes } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { schema, type TenantTx } from '@ocmgr/db';
import {
  type EnrichmentAdapter,
  EnrichmentError,
  type EnrichmentResult,
  mappedResult,
} from '@ocmgr/enrichment-core';
import { createPdl } from '@ocmgr/enrichment-pdl';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { readCredentials, setCredentials } from '../src/connections.js';
import {
  enrichMember,
  enrichmentCandidates,
  getEnrichmentUsage,
  recordEnrichmentCheck,
  requestEnrichment,
} from '../src/enrichment.js';
import { enrichmentJobs } from '../src/enrichment-jobs.js';
import { requestEligibleEnrichment, strongKeys } from '../src/enrichment-state.js';
import { rebuildKeys } from '../src/keys.js';
import { valueNorm } from '../src/normalise.js';
import {
  listOrganisations,
  rebuildOrganisations,
  recordOrganisationEnrichment,
} from '../src/organisations.js';
import { recomputeProfiles } from '../src/profiles.js';
import { derivedCompany, memberProvenance } from '../src/provenance.js';
import { redactMember } from '../src/redact.js';
import { setWorkspaceSettings } from '../src/team.js';

describe.skipIf(databaseUrl() === null)('BYO enrichment', () => {
  let t: TestDatabase;
  let oldKey: string | undefined;
  beforeAll(async () => {
    oldKey = process.env.OCMGR_MASTER_KEYS;
    process.env.OCMGR_MASTER_KEYS = `test:${randomBytes(32).toString('base64')}`;
    t = await freshDatabase();
  });
  afterAll(async () => {
    if (oldKey === undefined) delete process.env.OCMGR_MASTER_KEYS;
    else process.env.OCMGR_MASTER_KEYS = oldKey;
    await t?.close();
  });
  async function setup(
    options: {
      cap?: number;
      activity?: number;
      key?: boolean;
      email?: string;
      verified?: boolean;
      source?: 'vanilla' | 'slack-export';
    } = {},
  ) {
    const ws = await seedWorkspace(t.system);
    const member = await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(
        tx,
        options.source === 'slack-export' ? 'slack' : options.source,
      );
      if (options.source)
        await tx
          .update(schema.connections)
          .set({
            config:
              options.source === 'vanilla'
                ? { connector: 'vanilla', trustEmailConfirmed: true }
                : { connector: 'slack-export' },
          })
          .where(eq(schema.connections.id, c));
      const m = await seedIdentity(tx, c, { activity: options.activity ?? 3 });
      const run = await seedIngestRun(tx, c);
      await tx.insert(schema.observations).values({
        identityId: m.id,
        field: 'email',
        value: options.email ?? 'ada@acme.test',
        valueNorm: options.email ?? 'ada@acme.test',
        verified: options.verified ?? true,
        observedAt: new Date(),
        ingestRunId: run,
      });
      await tx.insert(schema.observations).values({
        identityId: m.id,
        field: 'title',
        value: 'Source title',
        valueNorm: 'source title',
        verified: false,
        observedAt: new Date(),
        ingestRunId: run,
      });
      const [provider] = await tx
        .insert(schema.connections)
        .values({
          kind: 'enrichment',
          name: 'PDL credentials',
          config: { connector: 'enrichment', provider: 'pdl' },
        })
        .returning({ id: schema.connections.id });
      if (!provider) throw new Error('Missing provider connection');
      if (options.key !== false)
        await setCredentials(tx, provider.id, { apiKey: 'fake-provider-key' });
      if (options.key === false) {
        // Historical configuration after a key was removed: the executor must still refuse it.
        await tx
          .update(schema.workspaceSettings)
          .set({ enrichmentCaps: { pdl: options.cap ?? 10, apollo: 0, mcp: 0 } });
      } else
        await setWorkspaceSettings(tx, { enrichmentCaps: { pdl: options.cap ?? 10, apollo: 0 } });
      await recomputeProfiles(tx, [m.memberId]);
      return m;
    });
    return {
      ws,
      member: member.memberId,
      identityId: member.id,
      run: <T>(f: (tx: TenantTx) => Promise<T>) => t.db.tenant(ws, f),
    };
  }
  it('previews bounded enrichment without persisting queue intents', async () => {
    const { member, run } = await setup();
    const snapshot = () => run((tx) => tx.select().from(schema.enrichmentRequests));
    const before = await snapshot();
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({ memberId: member, manual: false });
    const preview = await requestEnrichment(run, { id: member, dryRun: true });
    expect(preview).toMatchObject({ dryRun: true, members: 1 });
    expect(preview.projected).toContainEqual({ provider: 'pdl', maxCalls: 1 });
    expect(preview.results).toHaveLength(1);
    expect(await snapshot()).toEqual(before);
    const batch = await requestEnrichment(run, { limit: 1, dryRun: true });
    expect(batch.members).toBe(1);
    expect(await snapshot()).toEqual(before);
    const real = await requestEnrichment(run, { id: member });
    expect(real.results).toEqual(preview.results);
    const after = await snapshot();
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({
      memberId: member,
      manual: true,
      pending: true,
      failures: 0,
    });
  });
  function adapter(
    lookup: EnrichmentAdapter['lookup'],
    id: 'pdl' | 'apollo' = 'pdl',
  ): EnrichmentAdapter {
    return {
      id,
      costRank: id === 'pdl' ? 10 : 20,
      keyKinds: ['email', 'linkedin'],
      rateLimit: 100000,
      fieldsReturned: ['title', 'company', 'location_city', 'location_country', 'url', 'employees'],
      supports: (kind) => kind === 'email' || kind === 'linkedin',
      lookup,
      verify: async () => true,
    };
  }
  it('does not treat a verified shared mailbox as a person lookup key', async () => {
    const s = await setup({ verified: false });
    await s.run(async (tx) => {
      const [identity] = await tx.select().from(schema.identities);
      if (!identity) throw new Error('Missing identity');
      const run = await seedIngestRun(tx, identity.connectionId);
      await tx.insert(schema.observations).values({
        identityId: identity.id,
        field: 'email',
        value: 'support@acme.test',
        valueNorm: 'support@acme.test',
        verified: true,
        observedAt: new Date(),
        ingestRunId: run,
      });
    });
    let calls = 0;
    const result = await enrichMember(t.db, s.ws, s.member, {
      manual: true,
      providers: [
        adapter(async () => {
          calls++;
          return null;
        }),
      ],
    });
    expect(result.status).toBe('ineligible');
    expect(calls).toBe(0);
  });
  const hit: EnrichmentResult = {
    fragments: [
      { field: 'title', value: 'Provider title' },
      { field: 'location_city', value: 'London' },
    ],
  };
  it('each eligibility condition blocks independently; manual bypasses activity only', async () => {
    for (const options of [{ cap: 0 }, { activity: 2 }, { key: false }, { verified: false }]) {
      const s = await setup(options);
      let calls = 0;
      const providers = [
        adapter(async () => {
          calls++;
          return hit;
        }),
      ];
      await enrichMember(t.db, s.ws, s.member, { providers });
      expect(calls).toBe(0);
      const pending = await s.run((tx) => tx.select().from(schema.enrichmentRequests));
      expect(pending).toHaveLength(0);
      await enrichMember(t.db, s.ws, s.member, { providers, manual: true });
      expect(calls).toBe('activity' in options ? 1 : 0);
    }
  });
  it('reserves before I/O, stamps provenance, preserves source values and reuses the cache', async () => {
    const s = await setup();
    let calls = 0;
    const providers = [
      adapter(async () => {
        calls++;
        expect((await s.run((tx) => getEnrichmentUsage(tx))).providers[0]?.calls).toBe(1);
        return hit;
      }),
    ];
    const version = async () =>
      (
        await s.run((tx) =>
          tx
            .select({ version: schema.memberProfiles.version })
            .from(schema.memberProfiles)
            .where(eq(schema.memberProfiles.memberId, s.member)),
        )
      )[0]?.version ?? 0;
    const beforeVersion = await version();
    expect((await enrichMember(t.db, s.ws, s.member, { providers })).status).toBe('enriched');
    expect(await version()).toBe(beforeVersion + 1);

    expect((await enrichMember(t.db, s.ws, s.member, { providers })).cached).toBe(true);
    expect(calls).toBe(1);
    const p = await s.run((tx) => memberProvenance(tx, s.member));
    expect(p.rows.find((r) => r.field === 'title')?.value).toEqual(['Source title']);
    expect(p.rows.find((r) => r.field === 'location')?.sentence).toMatch(
      /^People Data Labs · \d{4}-\d{2}-\d{2}$/,
    );
    const observations = await s.run((tx) => tx.select().from(schema.observations));
    expect(observations.filter((o) => o.value === 'London')).toHaveLength(1);
    expect(observations.find((o) => o.value === 'London')?.verified).toBe(false);
  });
  /**
   * Reporting whether a provider key is on file must not unwrap the
   * workspace DEK or decrypt provider keys. Even under a master key that
   * cannot unwrap anything, the answer is unchanged.
   */
  it('reports a provider key on file without opening the vault', async () => {
    const s = await setup();
    const real = process.env.OCMGR_MASTER_KEYS;
    process.env.OCMGR_MASTER_KEYS = `test:${randomBytes(32).toString('base64')}`;
    try {
      const usage = await s.run((tx) => getEnrichmentUsage(tx));
      expect(usage.providers.find((p) => p.provider === 'pdl')?.hasKey).toBe(true);
      expect(usage.providers.find((p) => p.provider === 'apollo')?.hasKey).toBe(false);
      // The vault call needs a working master key; the presence check does not.
      await expect(
        s.run(async (tx) => {
          const [provider] = await tx
            .select({ id: schema.connections.id })
            .from(schema.connections)
            .where(eq(schema.connections.kind, 'enrichment'));
          if (!provider) throw new Error('Missing provider connection');
          return readCredentials(tx, provider.id);
        }),
      ).rejects.toThrow();
    } finally {
      process.env.OCMGR_MASTER_KEYS = real;
    }
    const cleared = await setup({ key: false });
    expect(
      (await cleared.run((tx) => getEnrichmentUsage(tx))).providers.find(
        (p) => p.provider === 'pdl',
      )?.hasKey,
    ).toBe(false);
  });
  /**
   * `recordOrganisationEnrichment` writes `employees` only for a domain
   * this member is derived to work at, never one the provider merely
   * volunteers.
   */
  it('writes a headcount only to an employer this member is already derived into', async () => {
    const employees = (s: Awaited<ReturnType<typeof setup>>) =>
      s.run(async (tx) =>
        (await tx.select().from(schema.organisations)).map((o) => [o.key, o.employees]),
      );
    const matched = await setup();
    expect(await employees(matched)).toEqual([['domain:acme.test', null]]);
    expect(
      (
        await enrichMember(t.db, matched.ws, matched.member, {
          manual: true,
          providers: [
            adapter(async () => ({
              fragments: [{ field: 'employees', value: '4200' }],
              organisationDomain: 'acme.test',
            })),
          ],
        })
      ).status,
    ).toBe('enriched');
    expect(await employees(matched)).toEqual([['domain:acme.test', 4200]]);

    // A company the provider named that nothing here derived writes nothing.
    const guessed = await setup();
    await enrichMember(t.db, guessed.ws, guessed.member, {
      manual: true,
      providers: [
        adapter(async () => ({
          fragments: [{ field: 'employees', value: '4200' }],
          organisationDomain: 'acquired-by.test',
        })),
      ],
    });
    expect(await employees(guessed)).toEqual([['domain:acme.test', null]]);
  });
  it.each([
    ['例え.テスト', 'xn--r8jz45g.xn--zckzah'],
    ['l·l.cat', 'xn--ll-0ea.cat'],
    ['ａｃｍｅ.jp', 'acme.jp'],
    ['ac\u00adme.test。', 'acme.test'],
  ] as const)(
    'applies a matched headcount to both employer spellings for %s',
    async (unicode, ascii) => {
      const s = await setup({ email: `ada@${unicode}`, verified: false });
      await s.run(async (tx) => {
        expect(await strongKeys(tx, s.member)).toEqual([{ kind: 'domain', value: ascii }]);
        const [identity] = await tx.select().from(schema.identities);
        if (!identity) throw new Error('Missing identity');
        const run = await seedIngestRun(tx, identity.connectionId);
        await tx.insert(schema.observations).values({
          identityId: identity.id,
          field: 'email',
          value: `ada@${ascii}`,
          valueNorm: `ada@${ascii}`,
          verified: false,
          observedAt: new Date(),
          ingestRunId: run,
        });
        await recomputeProfiles(tx, [s.member]);
        expect(await strongKeys(tx, s.member)).toEqual([{ kind: 'domain', value: ascii }]);
      });
      const provider: EnrichmentAdapter = {
        ...adapter(async (key) => {
          expect(key).toEqual({ kind: 'domain', value: ascii });
          return mappedResult({ employees: 70 }, unicode);
        }),
        keyKinds: ['domain'],
        supports: (kind) => kind === 'domain',
      };
      expect(
        (await enrichMember(t.db, s.ws, s.member, { manual: true, providers: [provider] })).status,
      ).toBe('enriched');
      const rows = await s.run((tx) => tx.select().from(schema.organisations));
      expect(Object.fromEntries(rows.map((row) => [row.domain, row.employees]))).toEqual({
        [unicode]: 70,
        [ascii]: 70,
      });
      await s.run(async (tx) => {
        const other = await seedIdentity(tx, await seedConnection(tx));
        for (const row of rows) {
          await tx
            .update(schema.organisationMembers)
            .set(row.domain === unicode ? { erasurePending: true } : { memberId: other.memberId })
            .where(eq(schema.organisationMembers.organisationId, row.id));
        }
        await recordOrganisationEnrichment(tx, {
          memberId: s.member,
          domain: ascii,
          employees: 100,
        });
        expect((await tx.select().from(schema.organisations)).map((row) => row.employees)).toEqual([
          70, 70,
        ]);
      });
    },
  );
  it('keeps a stored employer ID and its independent evidence across DNS label spellings', async () => {
    const address = 'Ada@AcMe。JP.';
    const domain = 'acme。jp.';
    // A retained value_norm can contain alternate domain separators.
    const stored = `ada@${domain}`;
    expect(valueNorm('email', address)).toBe(stored);
    const s = await setup({ email: stored, verified: false });
    expect(derivedCompany({ email: address }, new Set(['acme.jp']))).toBeNull();
    await s.run(async (tx) => {
      const [before] = await tx.select().from(schema.organisations);
      if (!before) throw Error('Missing observed employer');
      expect(before).toMatchObject({ key: `domain:${domain}`, domain, name: 'Acme' });
      await rebuildKeys(tx, [s.identityId]);
      const rebuilt = await tx
        .select()
        .from(schema.identityKeys)
        .where(eq(schema.identityKeys.identityId, s.identityId));
      expect(rebuilt).toContainEqual(
        expect.objectContaining({ kind: 'email', value: 'ada@acme。jp' }),
      );
      await tx
        .update(schema.organisations)
        .set({ name: 'Acme。jp' })
        .where(eq(schema.organisations.id, before.id));
      await rebuildOrganisations(tx);
      expect(await tx.select().from(schema.organisations)).toEqual([
        expect.objectContaining({
          id: before.id,
          key: before.key,
          name: 'Acme',
        }),
      ]);
      expect((await memberProvenance(tx, s.member)).rows).toContainEqual({
        field: 'company',
        value: ['Acme'],
        derived: true,
        sentence: 'Email domain',
      });
      expect(await strongKeys(tx, s.member)).toEqual([{ kind: 'domain', value: 'acme.jp' }]);
    });
  });
  it.each(['ｇｍａｉｌ.com', 'gmail.com。', 'Gmail｡com', 'gmai\u00adl.com', 'gmai\u{e01ef}l.com｡'])(
    'keeps the freemail spelling %s out of the employer graph, filters and lookups',
    async (domain) => {
      const s = await setup({ email: `ada@${domain}`, verified: false });
      expect((await s.run((tx) => listOrganisations(tx))).organisations).toEqual([]);
      await s.run(async (tx) => {
        // An older derivation may already have materialised this same address as an employer.
        const [legacy] = await tx
          .insert(schema.organisations)
          .values({
            key: `domain:${domain}`,
            domain,
            kind: 'email_domain',
            name: domain,
            memberCount: 1,
          })
          .returning({ id: schema.organisations.id });
        if (!legacy) throw Error('Missing legacy employer');
        await tx
          .insert(schema.organisationMembers)
          .values({ organisationId: legacy.id, memberId: s.member });
        expect((await listOrganisations(tx, { corporateOnly: true })).total).toBe(0);
        expect(await strongKeys(tx, s.member)).toEqual([]);
        await rebuildOrganisations(tx);
        expect((await listOrganisations(tx)).total).toBe(0);
      });
      expect(await s.run((tx) => strongKeys(tx, s.member))).toEqual([]);
      const result = await enrichMember(t.db, s.ws, s.member, {
        manual: true,
        providers: [
          adapter(async () => {
            throw new Error('Unexpected provider lookup');
          }),
        ],
      });
      expect(result.status).toBe('ineligible');
    },
  );
  it('a cached miss falls through and the first hit stops the waterfall', async () => {
    const s = await setup();
    await s.run(async (tx) => {
      const [c] = await tx
        .insert(schema.connections)
        .values({
          kind: 'enrichment',
          name: 'Apollo credentials',
          config: { connector: 'enrichment', provider: 'apollo' },
        })
        .returning({ id: schema.connections.id });
      if (!c) throw new Error('Missing Apollo connection');
      await setCredentials(tx, c.id, { apiKey: 'fake-apollo' });
      await setWorkspaceSettings(tx, { enrichmentCaps: { pdl: 10, apollo: 10 } });
    });
    let pdl = 0,
      apollo = 0;
    const providers = [
      adapter(async () => {
        apollo++;
        return hit;
      }, 'apollo'),
      adapter(async () => {
        pdl++;
        return null;
      }),
    ];
    expect((await enrichMember(t.db, s.ws, s.member, { providers })).provider).toBe('apollo');
    await enrichMember(t.db, s.ws, s.member, { providers });
    expect([pdl, apollo]).toEqual([1, 1]);
    const other = await setup();
    let unnecessary = 0;
    await enrichMember(t.db, other.ws, other.member, {
      providers: [
        adapter(async () => hit),
        adapter(async () => {
          unnecessary++;
          return hit;
        }, 'apollo'),
      ],
    });
    expect(unnecessary).toBe(0);
  });
  it('falls through an errored-body 404 to the next provider and caches the miss', async () => {
    const s = await setup();
    await s.run(async (tx) => {
      const [c] = await tx
        .insert(schema.connections)
        .values({
          kind: 'enrichment',
          name: 'Apollo credentials',
          config: { connector: 'enrichment', provider: 'apollo' },
        })
        .returning({ id: schema.connections.id });
      if (!c) throw new Error('Missing Apollo connection');
      await setCredentials(tx, c.id, { apiKey: 'fake-apollo' });
      await setWorkspaceSettings(tx, { enrichmentCaps: { pdl: 10, apollo: 10 } });
    });
    let pdl = 0,
      apollo = 0;
    const providers = [
      createPdl({
        fetch: async () => {
          pdl++;
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new Error('secret body error'));
              },
            }),
            { status: 404 },
          );
        },
      }),
      adapter(async () => {
        apollo++;
        return hit;
      }, 'apollo'),
    ];
    expect(await enrichMember(t.db, s.ws, s.member, { providers })).toMatchObject({
      status: 'enriched',
      provider: 'apollo',
    });
    const cache = await s.run((tx) => tx.select().from(schema.enrichmentCache));
    expect(cache.find((row) => row.provider === 'pdl')).toMatchObject({
      result: null,
      fetchedAt: expect.any(Date),
      leaseToken: null,
    });
    expect(await enrichMember(t.db, s.ws, s.member, { providers })).toMatchObject({
      provider: 'apollo',
      cached: true,
    });
    expect([pdl, apollo]).toEqual([1, 1]);
  });
  it('caps concurrent calls and partitions the cache by workspace', async () => {
    const s = await setup({ cap: 1 });
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let started!: () => void;
    const ready = new Promise<void>((r) => {
      started = r;
    });
    const providers = [
      adapter(async () => {
        calls++;
        started();
        await gate;
        return hit;
      }),
    ];
    const first = enrichMember(t.db, s.ws, s.member, { providers });
    await ready;
    expect((await enrichMember(t.db, s.ws, s.member, { providers })).status).toBe('busy');
    release();
    await first;
    expect(calls).toBe(1);
    const other = await setup({ cap: 1 });
    await enrichMember(t.db, other.ws, other.member, { providers });
    expect(calls).toBe(2);
  });
  it('preserves provider pacing when the monthly budget resets', async () => {
    const s = await setup({ cap: 1 });
    const today = new Date();
    const boundary = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1);
    let clock = new Date(boundary - 5000);
    let calls = 0;
    const providers = [
      adapter(async () => {
        calls++;
        if (calls === 1) throw new EnrichmentError('rate_limit', 429, 120);
        return hit;
      }),
    ];
    const run = () =>
      enrichMember(t.db, s.ws, s.member, { manual: true, providers, now: () => clock });
    expect((await run()).status).toBe('failed');
    clock = new Date(boundary + 5000);
    expect(await run()).toMatchObject({ status: 'busy', retryAfterSeconds: 110 });
    expect((await s.run((tx) => getEnrichmentUsage(tx, clock))).providers[0]?.calls).toBe(0);
    clock = new Date(boundary + 115_000);
    expect((await run()).status).toBe('enriched');
    expect(calls).toBe(2);
    expect((await s.run((tx) => getEnrichmentUsage(tx, clock))).providers[0]?.calls).toBe(1);
  });
  it('keeps the longest cooldown when concurrent provider refusals finish out of order', async () => {
    const s = await setup();
    const second = await s.run(async (tx) => {
      const connection = await seedConnection(tx);
      const identity = await seedIdentity(tx, connection);
      await tx.insert(schema.observations).values({
        identityId: identity.id,
        field: 'email',
        value: 'grace@example.test',
        valueNorm: 'grace@example.test',
        observedAt: new Date(),
        ingestRunId: await seedIngestRun(tx, connection),
        verified: true,
      });
      return identity.memberId;
    });
    let clock = new Date();
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const providers = [
      adapter(async () => {
        if (++calls === 1) {
          started();
          await gate;
          throw new EnrichmentError('rate_limit', 429, 10);
        }
        throw new EnrichmentError('rate_limit', 429, 120);
      }),
    ];
    const run = (member: string) =>
      enrichMember(t.db, s.ws, member, { manual: true, providers, now: () => clock });
    const first = run(s.member);
    try {
      await ready;
      clock = new Date(clock.getTime() + 1000);
      expect((await run(second)).status).toBe('failed');
    } finally {
      release();
      await first;
    }
    clock = new Date(clock.getTime() + 20_000);
    expect(await run(second)).toMatchObject({ status: 'busy', retryAfterSeconds: 100 });
    expect(calls).toBe(2);
  });
  it('retains a cap-one reservation after HTTP 200 headers and an interrupted body', async () => {
    const s = await setup({ cap: 1 });
    let calls = 0;
    let response: ServerResponse | undefined;
    const server = createServer((_req, res) => {
      calls++;
      response = res;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"likelihood":6,"data":');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No test server');
    const providers = [
      createPdl({
        fetch: async (_url, init) => {
          const result = await fetch(`http://127.0.0.1:${address.port}/person`, init);
          expect(result.status).toBe(200);
          // Destroy only after fetch has delivered success headers, not before response.
          response?.destroy();
          return result;
        },
      }),
    ];
    const now = new Date();
    try {
      const first = await enrichMember(t.db, s.ws, s.member, {
        providers,
        now: () => now,
      }).catch((error: EnrichmentError) => ({ status: error.kind }));
      expect.soft(first.status).toBe('failed');
      expect.soft((await s.run((tx) => getEnrichmentUsage(tx, now))).providers[0]).toMatchObject({
        calls: 1,
        remaining: 0,
      });
      const second = await enrichMember(t.db, s.ws, s.member, {
        providers,
        now: () => new Date(now.getTime() + 2000),
      }).catch((error: EnrichmentError) => ({ status: error.kind }));
      expect.soft(second.status).toBe('off');
      expect.soft(calls).toBe(1);
      expect(await s.run((tx) => tx.select().from(schema.enrichmentCache))).toMatchObject([
        { fetchedAt: null, result: null, leaseToken: null, leaseUntil: null },
      ]);
      expect(
        (await s.run((tx) => memberProvenance(tx, s.member))).rows.some((r) =>
          r.sentence?.includes('People Data Labs'),
        ),
      ).toBe(false);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
    }
  });
  it('network failures release reservations; provider refusals consume them', async () => {
    for (const kind of ['network', 'http'] as const) {
      const s = await setup({ cap: 1 });
      const call = enrichMember(t.db, s.ws, s.member, {
        providers: [
          adapter(async () => {
            throw new EnrichmentError(kind, kind === 'http' ? 401 : undefined);
          }),
        ],
      });
      if (kind === 'network') await expect(call).rejects.toMatchObject({ kind });
      else expect((await call).status).toBe('failed');
      expect((await s.run((tx) => getEnrichmentUsage(tx))).providers[0]?.calls).toBe(
        kind === 'network' ? 0 : 1,
      );
    }
  });
  it.each(['network', 'interrupted', 'malformed', 'oversized', '401', '429', '500'] as const)(
    'job accounting and retries preserve the %s classification',
    async (failure) => {
      const s = await setup({ cap: 1 });
      let calls = 0;
      let clock = new Date();
      const provider = createPdl({
        fetch: async () => {
          calls++;
          if (failure === 'network') throw new Error('private network detail');
          if (failure === 'interrupted')
            return new Response(
              new ReadableStream({
                start(controller) {
                  controller.error(new Error('private body detail'));
                },
              }),
              { status: 200 },
            );
          if (failure === 'malformed') return new Response('{');
          if (failure === 'oversized') return new Response('x'.repeat(1024 * 1024 + 1));
          return new Response('private refusal', {
            status: Number(failure),
            headers: { 'retry-after': '120' },
          });
        },
      });
      const job = enrichmentJobs([provider]).process;
      const run = () =>
        job.run(
          { workspaceId: s.ws, memberId: s.member },
          {
            jobId: 'enrichment-test',
            jobName: job.name,
            db: t.db,
            now: () => clock,
            log: () => {},
            enqueue: async () => null,
          },
        );
      expect(job.queue?.retryLimit).toBe(3);
      const attempts = failure === 'network' ? 4 : 1;
      for (let attempt = 1; attempt <= attempts; attempt++) {
        if (failure === 'network' && attempt <= 3) {
          await expect(run()).rejects.toMatchObject({ kind: 'network' });
        } else await run();
        const [request] = await s.run((tx) => tx.select().from(schema.enrichmentRequests));
        expect(request).toMatchObject({
          pending: failure === 'network' && attempt <= 3,
          failures: failure === 'network' ? attempt : 0,
          lastStatus: failure === 'network' ? 'network' : 'failed',
        });
        expect((await s.run((tx) => getEnrichmentUsage(tx, clock))).providers[0]).toMatchObject({
          calls: failure === 'network' ? 0 : 1,
          remaining: failure === 'network' ? 1 : 0,
        });
        if (failure === '429') {
          const [usage] = await s.run((tx) => tx.select().from(schema.enrichmentUsage));
          expect(usage?.nextCallAt).toEqual(new Date(clock.getTime() + 120000));
        }
        clock = new Date(clock.getTime() + 180000);
      }
      // Completed requests cannot be retried by a subsequent worker delivery.
      await run();
      expect(calls).toBe(attempts);
      expect(await s.run((tx) => tx.select().from(schema.enrichmentCache))).toMatchObject([
        { fetchedAt: null, result: null, leaseToken: null, leaseUntil: null },
      ]);
    },
  );
  it.each(['network', 'interrupted'] as const)(
    'erasure during a %s failure cannot recreate cache or refund a removed lease',
    async (failure) => {
      const s = await setup({ cap: 1 });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let started!: () => void;
      const ready = new Promise<void>((resolve) => {
        started = resolve;
      });
      const provider = createPdl({
        fetch: async () => {
          if (failure === 'network') {
            started();
            await gate;
            throw new Error('private network detail');
          }
          return new Response(
            new ReadableStream({
              async pull(controller) {
                started();
                await gate;
                controller.error(new Error('private body detail'));
              },
            }),
            { status: 200 },
          );
        },
      });
      const call = enrichMember(t.db, s.ws, s.member, { providers: [provider] }).catch(
        (error: EnrichmentError) => ({ status: error.kind }),
      );
      await ready;
      try {
        await redactMember(t.db, s.ws, { memberId: s.member, reason: 'in-flight failure' });
      } finally {
        release();
      }
      expect((await call).status).toBe(failure === 'network' ? 'network' : 'failed');
      expect((await s.run((tx) => getEnrichmentUsage(tx))).providers[0]?.calls).toBe(1);
      expect(await s.run((tx) => tx.select().from(schema.enrichmentCache))).toHaveLength(0);
      expect(await s.run((tx) => tx.select().from(schema.enrichmentRequests))).toHaveLength(0);
      expect((await s.run((tx) => memberProvenance(tx, s.member))).rows).toHaveLength(0);
      expect((await enrichMember(t.db, s.ws, s.member, { providers: [provider] })).status).toBe(
        'erased',
      );
    },
  );
  it('expires cached misses after 90 days', async () => {
    const s = await setup();
    let calls = 0;
    const providers = [
      adapter(async () => {
        calls++;
        return null;
      }),
    ];
    await enrichMember(t.db, s.ws, s.member, { providers, manual: true });
    await s.run((tx) =>
      tx.update(schema.enrichmentCache).set({ fetchedAt: new Date(Date.now() - 91 * 86400000) }),
    );
    await enrichMember(t.db, s.ws, s.member, {
      providers,
      manual: true,
      now: () => new Date(Date.now() + 1000),
    });
    expect(calls).toBe(2);
  });
  it('erasure deletes cached values and fences a response already in flight', async () => {
    const s = await setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let started!: () => void;
    const ready = new Promise<void>((r) => {
      started = r;
    });
    const call = enrichMember(t.db, s.ws, s.member, {
      providers: [
        adapter(async () => {
          started();
          await gate;
          return hit;
        }),
      ],
    });
    await ready;
    await redactMember(t.db, s.ws, { memberId: s.member, reason: 'test erasure' });
    release();
    expect((await call).status).toBe('erased');
    expect((await s.run((tx) => getEnrichmentUsage(tx))).providers[0]?.calls).toBe(1);
    expect(await s.run((tx) => tx.select().from(schema.enrichmentCache))).toHaveLength(0);
    expect(await s.run((tx) => tx.select().from(schema.enrichmentRequests))).toHaveLength(0);
    expect((await s.run((tx) => memberProvenance(tx, s.member))).rows).toHaveLength(0);
  });
  it.each(['vanilla', 'slack-export'] as const)(
    'erases cached personal data after %s email verification is withdrawn',
    async (source) => {
      const s = await setup({ source });
      expect(
        await enrichMember(t.db, s.ws, s.member, {
          providers: [adapter(async () => hit)],
        }),
      ).toMatchObject({ status: 'enriched', cached: false });
      expect(await s.run((tx) => tx.select().from(schema.enrichmentCache))).toHaveLength(1);
      await s.run(async (tx) => {
        const [identity] = await tx
          .select()
          .from(schema.identities)
          .where(eq(schema.identities.id, s.identityId));
        if (!identity) throw new Error('Missing identity');
        if (source === 'vanilla') {
          await tx
            .update(schema.connections)
            .set({ config: { connector: 'vanilla', trustEmailConfirmed: false } })
            .where(eq(schema.connections.id, identity.connectionId));
        } else {
          const run = await seedIngestRun(tx, identity.connectionId);
          await tx.insert(schema.observations).values({
            identityId: identity.id,
            ingestRunId: run,
            field: 'email',
            value: 'ada@acme.test',
            valueNorm: 'ada@acme.test',
            verified: false,
            observedAt: new Date(Date.now() + 1000),
          });
        }
        expect((await strongKeys(tx, s.member)).filter((key) => key.kind === 'email')).toEqual([]);
      });
      await redactMember(t.db, s.ws, { memberId: s.member, reason: 'test erasure' });
      expect(await s.run((tx) => tx.select().from(schema.enrichmentCache))).toHaveLength(0);
    },
  );
  it('persists automatic eligibility once without spending inside profile recompute', async () => {
    const s = await setup();
    await s.run((tx) => requestEligibleEnrichment(tx, [s.member]));
    const rows = await s.run((tx) => tx.select().from(schema.enrichmentRequests));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ pending: true, manual: false });
    expect((await s.run((tx) => getEnrichmentUsage(tx))).providers[0]?.calls).toBe(0);
  });
  it('batches eligibility without weakening activity and erasure gates', async () => {
    const s = await setup();
    const ids = await s.run(async (tx) => {
      const connection = await seedConnection(tx);
      const run = await seedIngestRun(tx, connection);
      const ids: string[] = [];
      for (const activity of [2, 3, 4]) {
        const m = await seedIdentity(tx, connection, { activity });
        await tx.insert(schema.observations).values({
          identityId: m.id,
          ingestRunId: run,
          field: 'email',
          value: `person${activity}@acme.test`,
          valueNorm: `person${activity}@acme.test`,
          verified: true,
          observedAt: new Date(),
        });
        ids.push(m.memberId);
      }
      await tx
        .insert(schema.auditEvents)
        .values({ actorType: 'system', action: 'member.redacted', subjects: { memberId: ids[2] } });
      await requestEligibleEnrichment(tx, [...ids, ...ids]);
      return ids;
    });
    const pending = await s.run((tx) => tx.select().from(schema.enrichmentRequests));
    expect(pending.map((r) => r.memberId).sort()).toEqual([s.member, ids[1]].sort());
  });

  it('offers bulk candidates that have a key, and moves on between runs', async () => {
    const s = await setup();
    // Three more members: two with a lookup key, one with nothing to look up by.
    const extra = await s.run(async (tx) => {
      const c = await seedConnection(tx);
      const run = await seedIngestRun(tx, c);
      const ids: string[] = [];
      for (const [i, field] of (['email', 'profile_url', null] as const).entries()) {
        const m = await seedIdentity(tx, c, { activity: 0 });
        if (field)
          await tx.insert(schema.observations).values({
            identityId: m.id,
            field,
            value: field === 'email' ? `bulk${i}@acme.test` : `https://acme.test/u/${i}`,
            valueNorm: field === 'email' ? `bulk${i}@acme.test` : `https://acme.test/u/${i}`,
            verified: field === 'email',
            observedAt: new Date(),
            ingestRunId: run,
          });
        ids.push(m.memberId);
      }
      return ids;
    });
    const keyless = extra[2] as string;
    const first = await s.run((tx) => enrichmentCandidates(tx, 10));
    // A member with no email and no URL is not a candidate: offering it would
    // make `--limit` and the projected call count misleading.
    expect(first).not.toContain(keyless);
    expect(first).toHaveLength(3);

    // A bounded run works through the front of the queue; the next one has to
    // offer the members it did not reach, not the same ones again.
    const page = await s.run((tx) => enrichmentCandidates(tx, 2));
    expect(page).toHaveLength(2);
    for (const id of page) await s.run((tx) => recordEnrichmentCheck(tx, id, 'miss'));
    const next = await s.run((tx) => enrichmentCandidates(tx, 2));
    expect(next).toEqual(first.filter((id) => !page.includes(id)));

    // Inside the 90-day cache window a checked member is not re-offered; past it
    // the lookup is a real one again.
    expect(await s.run((tx) => enrichmentCandidates(tx, 10))).toEqual(next);
    const later = new Date(Date.now() + 91 * 86400000);
    expect(await s.run((tx) => enrichmentCandidates(tx, 10, later))).toHaveLength(3);
  });
});
