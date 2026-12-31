import { randomBytes } from 'node:crypto';
import { schema } from '@ocmgr/db';
import type { EnrichmentAdapter } from '@ocmgr/enrichment-core';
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
import { setCredentials } from '../src/connections.js';
import { enrichMember, getEnrichmentUsage } from '../src/enrichment.js';
import { enrichmentJobs } from '../src/enrichment-jobs.js';
import { resolveMemberId } from '../src/member-resolution.js';
import { mergeMembers } from '../src/merge-members.js';
import { memberProvenance } from '../src/provenance.js';
import { redactMember } from '../src/redact.js';
import { setWorkspaceSettings } from '../src/team.js';
import { splitMemberIdentity } from '../src/unmerge.js';

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
describe.skipIf(databaseUrl() === null)('enrichment across a concurrent merge', () => {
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
  it.each(['manual', 'automatic', 'split', 'erased'] as const)(
    'revalidates a paid %s result against the live member',
    async (mode) => {
      const ws = await seedWorkspace(t.system);
      const members = await t.db.tenant(ws, async (tx) => {
        const source = await seedConnection(tx);
        const original = await seedIdentity(tx, source, { activity: mode === 'automatic' ? 3 : 0 });
        const survivor = await seedIdentity(tx, source, { activity: mode === 'automatic' ? 4 : 1 });
        const run = await seedIngestRun(tx, source);
        await tx.insert(schema.observations).values({
          identityId: original.id,
          field: 'email',
          value: 'ada@acme.test',
          valueNorm: 'ada@acme.test',
          verified: true,
          observedAt: new Date(),
          ingestRunId: run,
        });
        const [provider] = await tx
          .insert(schema.connections)
          .values({
            kind: 'enrichment',
            name: 'PDL',
            config: { connector: 'enrichment', provider: 'pdl' },
          })
          .returning({ id: schema.connections.id });
        if (!provider) throw new Error('Missing provider');
        await setCredentials(tx, provider.id, { apiKey: 'fake-key' });
        await setWorkspaceSettings(tx, { enrichmentCaps: { pdl: 10, apollo: 0 } });
        if (mode === 'automatic')
          await tx.insert(schema.enrichmentRequests).values({ memberId: original.memberId });
        return { original: original.memberId, survivor: survivor.memberId, identity: original.id };
      });
      const started = barrier(),
        finish = barrier();
      let calls = 0;
      const provider: EnrichmentAdapter = {
        id: 'pdl',
        costRank: 10,
        keyKinds: ['email'],
        rateLimit: 100000,
        fieldsReturned: ['title'],
        supports: (kind) => kind === 'email',
        verify: async () => true,
        lookup: async () => {
          calls++;
          started.release();
          await finish.promise;
          return { fragments: [{ field: 'title', value: 'Provider title' }] };
        },
      };
      const job = enrichmentJobs([provider]).process;
      const runJob = (memberId: string) =>
        job.run(
          { workspaceId: ws, memberId },
          {
            jobId: 'enrichment-merge-test',
            jobName: job.name,
            db: t.db,
            now: () => new Date(),
            log: () => {},
            enqueue: async () => null,
          },
        );
      const lookup =
        mode === 'automatic'
          ? runJob(members.original)
          : enrichMember(t.db, ws, members.original, { manual: true, providers: [provider] });
      await started.promise;
      try {
        const merged = await t.db.tenant(ws, (tx) =>
          mergeMembers(tx, {
            memberId: members.original,
            otherMemberId: members.survivor,
            reason: 'Same person',
          }),
        );
        expect(merged.memberId).toBe(members.survivor);
        if (mode === 'erased')
          await redactMember(t.db, ws, { memberId: members.survivor, reason: 'Erase after merge' });
        if (mode === 'split')
          await t.db.tenant(ws, (tx) =>
            splitMemberIdentity(tx, members.identity, {
              by: { type: 'user' },
              reason: 'Wrong person',
              allowPinned: true,
              neverAgain: true,
            }),
          );
      } finally {
        finish.release();
      }
      const result = await lookup;
      const currentMember = await t.db.tenant(ws, (tx) => resolveMemberId(tx, members.original));
      if (mode === 'split') {
        // The saved reference follows the original account and its verified key.
        expect(currentMember).not.toBe(members.survivor);
        const [account] = await t.db.tenant(ws, (tx) =>
          tx.select().from(schema.identities).where(eq(schema.identities.id, members.identity)),
        );
        expect(currentMember).toBe(account?.memberId);
        expect(
          (await t.db.tenant(ws, (tx) => memberProvenance(tx, members.survivor))).rows.some((row) =>
            row.value.includes('Provider title'),
          ),
        ).toBe(false);
      } else expect(currentMember).toBe(members.survivor);
      expect((await t.db.tenant(ws, (tx) => getEnrichmentUsage(tx))).providers[0]?.calls).toBe(1);
      if (mode === 'erased') {
        expect(result).toMatchObject({ status: 'erased', fragments: 0 });
        expect(
          (await t.db.tenant(ws, (tx) => tx.select().from(schema.enrichmentCache))).every(
            (row) => row.fetchedAt === null && row.result === null,
          ),
        ).toBe(true);
        expect(
          (await t.db.tenant(ws, (tx) => memberProvenance(tx, members.survivor))).rows.some((row) =>
            row.value.includes('Provider title'),
          ),
        ).toBe(false);
        return;
      }
      if (mode === 'automatic') {
        const rows = await t.db.tenant(ws, (tx) => tx.select().from(schema.enrichmentRequests));
        expect(rows.find((row) => row.memberId === members.original)).toMatchObject({
          pending: false,
          lastStatus: 'enriched',
        });
        expect(rows.find((row) => row.memberId === members.survivor)).toMatchObject({
          pending: true,
        });
        await runJob(members.survivor);
        const completed = await t.db.tenant(ws, (tx) =>
          tx.select().from(schema.enrichmentRequests),
        );
        expect(completed.find((row) => row.memberId === members.survivor)).toMatchObject({
          pending: false,
          lastStatus: 'enriched',
        });
        expect(calls).toBe(1);
      } else
        expect(result).toMatchObject({
          memberId: currentMember,
          status: 'enriched',
          cached: false,
          fragments: 1,
        });
      expect(
        (await t.db.tenant(ws, (tx) => memberProvenance(tx, currentMember))).rows.some((row) =>
          row.value.includes('Provider title'),
        ),
      ).toBe(true);
      const entries = await t.db.tenant(ws, (tx) => tx.select().from(schema.enrichmentCache));
      expect(entries).toMatchObject([
        {
          result: { fragments: [{ field: 'title', value: 'Provider title' }] },
          leaseToken: null,
          leaseUntil: null,
        },
      ]);
      expect(entries[0]?.fetchedAt).toBeInstanceOf(Date);
      const cached = await enrichMember(t.db, ws, members.original, {
        manual: true,
        providers: [provider],
      });
      expect(cached).toMatchObject({
        memberId: currentMember,
        status: 'enriched',
        cached: true,
      });
      expect(calls).toBe(1);
    },
  );

  it('asks again about whoever is left when the looked-up account is split off', async () => {
    const ws = await seedWorkspace(t.system);
    const { member, ada } = await t.db.tenant(ws, async (tx) => {
      const source = await seedConnection(tx);
      const people = [];
      for (const value of ['ada@acme.test', 'bea@acme.test']) {
        // Bea's activity keeps the member, and is enough to be looked up on.
        const person = await seedIdentity(tx, source, { activity: people.length ? 4 : 1 });
        await tx.insert(schema.observations).values({
          identityId: person.id,
          field: 'email',
          value,
          valueNorm: value,
          verified: true,
          observedAt: new Date(),
          ingestRunId: await seedIngestRun(tx, source),
        });
        people.push(person);
      }
      const [ada, bea] = people as [(typeof people)[0], (typeof people)[0]];
      const merged = await mergeMembers(tx, {
        memberId: bea.memberId,
        otherMemberId: ada.memberId,
      });
      const [provider] = await tx
        .insert(schema.connections)
        .values({
          kind: 'enrichment',
          name: 'PDL',
          config: { connector: 'enrichment', provider: 'pdl' },
        })
        .returning({ id: schema.connections.id });
      await setCredentials(tx, provider?.id as string, { apiKey: 'fake-key' });
      await setWorkspaceSettings(tx, { enrichmentCaps: { pdl: 10, apollo: 0 } });
      await tx.insert(schema.enrichmentRequests).values({ memberId: merged.memberId });
      return { member: merged.memberId, ada: ada.id };
    });
    const asked: string[] = [];
    const job = enrichmentJobs([
      {
        id: 'pdl',
        costRank: 10,
        keyKinds: ['email'],
        rateLimit: 100000,
        fieldsReturned: ['title'],
        supports: (kind) => kind === 'email',
        verify: async () => true,
        lookup: async (key) => {
          asked.push(key.value);
          if (asked.length === 1)
            await t.db.tenant(ws, (tx) =>
              splitMemberIdentity(tx, ada, {
                by: { type: 'user' },
                reason: 'Wrong person',
                allowPinned: true,
              }),
            );
          return { fragments: [{ field: 'title', value: `About ${key.value}` }] };
        },
      },
    ]).process;
    const request = async (later: number) => {
      await job.run(
        { workspaceId: ws, memberId: member },
        {
          jobId: 'enrichment-split-test',
          jobName: job.name,
          db: t.db,
          now: () => new Date(Date.now() + later),
          log: () => {},
          enqueue: async () => null,
        },
      );
      const rows = await t.db.tenant(ws, (tx) => tx.select().from(schema.enrichmentRequests));
      return rows.find((row) => row.memberId === member);
    };
    expect(await request(0)).toMatchObject({ pending: true, lastStatus: 'busy' });
    expect(await request(5000)).toMatchObject({ pending: false, lastStatus: 'enriched' });
    expect(asked).toEqual(['ada@acme.test', 'bea@acme.test']);
  });
});
