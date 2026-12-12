/**
 * A stored `verified: true` counts only while the connection that recorded it
 * would still say so.
 *
 * Vanilla vouches for addresses only when the connection sets
 * `trustEmailConfirmed`. Append-only observations can retain `verified: true`
 * from a configuration that trusted them. The scorer ORs `verified` across
 * sightings, so the loader re-applies the connector's own rule
 * (`connectionTrustsEmailVerification`) to every sighting it reads, without
 * rewriting any of them.
 */
import { scorePair } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { readEmailTrust, verifiedSightingSql } from '../src/email-trust.js';
import { strongKeys } from '../src/enrichment-state.js';
import { loadIdentities } from '../src/load.js';
import { setWorkspaceSettings } from '../src/team.js';
import {
  getWorkspaceSettings,
  isTeamMemberSetSql,
  isTeamMemberSql,
  teamMemberIds,
} from '../src/team-state.js';

type Kind = (typeof schema.SOURCE_KINDS)[number];

const inList = (ids: readonly string[]) =>
  sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  );

/**
 * `verifiedSightingSql` over the sightings `where` selects (alias `o`, its
 * identity `oi`), with the connections read in TypeScript and, separately,
 * decided in SQL (a settings object `getWorkspaceSettings` did not build).
 * The two must agree row for row.
 */
async function verifiedRows(tx: TenantTx, where: SQL): Promise<{ id: string; ok: boolean }[]> {
  const read = async (reading: Awaited<ReturnType<typeof readEmailTrust>> | null) =>
    (
      await tx.execute<{ id: string; ok: boolean }>(
        sql`select o.id, ${verifiedSightingSql(reading, sql`o`, sql`oi.connection_id`, sql`o.verified`)} as ok
            from ${schema.observations} o join ${schema.identities} oi on oi.id = o.identity_id
            where ${where} order by o.observed_at, o.created_at`,
      )
    ).rows;
  const taken = await read(await readEmailTrust(tx));
  expect(await read(null)).toEqual(taken);
  return taken;
}

describe.skipIf(databaseUrl() === null)(
  'email verification follows the connection’s current trust',
  () => {
    let t: TestDatabase;
    let ws: string;

    beforeAll(async () => {
      t = await freshDatabase();
      ws = await seedWorkspace(t.system);
    });
    afterAll(async () => {
      await t?.close();
    });

    let n = 0;
    async function account(
      tx: TenantTx,
      kind: Kind,
      config: Record<string, unknown>,
      sightings: {
        verified: boolean;
        at: string;
        field?: 'email' | 'commit_email' | 'xref';
        email?: string;
      }[],
    ): Promise<{ id: string; memberId: string; connectionId: string }> {
      n += 1;
      const [c] = await tx
        .insert(schema.connections)
        .values({ kind, name: `${kind}-${n}`, config })
        .returning({ id: schema.connections.id });
      if (c === undefined) throw new Error('no connection');
      const run = await seedIngestRun(tx, c.id);
      const [m] = (
        await tx.execute<{ id: string }>(sql`insert into members default values returning id`)
      ).rows;
      if (m === undefined) throw new Error('no member');
      const [i] = await tx
        .insert(schema.identities)
        .values({ connectionId: c.id, sourceKind: kind, externalId: `x${n}`, memberId: m.id })
        .returning({ id: schema.identities.id });
      if (i === undefined) throw new Error('no identity');
      for (const s of sightings) {
        const field = s.field ?? 'email';
        const value = field === 'xref' ? 'github:ada' : (s.email ?? 'ada@example.com');
        await tx.insert(schema.observations).values({
          identityId: i.id,
          field,
          value,
          valueNorm: value,
          verified: s.verified,
          observedAt: new Date(s.at),
          ingestRunId: run,
        });
      }
      return { id: i.id, memberId: m.id, connectionId: c.id };
    }

    /** A pre-upgrade verified sighting, then the post-upgrade re-read that says otherwise. */
    const OLD_THEN_NEW = [
      { verified: true, at: '2026-01-01T00:00:00Z' },
      { verified: false, at: '2026-10-05T00:00:00Z' },
    ];
    const VERIFIED = [{ verified: true, at: '2026-01-01T00:00:00Z' }];

    async function scoreAgainstGithub(
      kind: Kind,
      config: Record<string, unknown>,
      sightings = OLD_THEN_NEW,
    ) {
      return t.db.tenant(ws, async (tx) => {
        const subject = await account(tx, kind, config, sightings);
        // Another source kind than the subject's: two GitHub accounts sharing an
        // address is a different rule's business.
        const github = await account(tx, kind === 'github' ? 'discourse' : 'github', {}, VERIFIED);
        const loaded = await loadIdentities(tx, [subject.id, github.id]);
        const a = loaded.find((x) => x.id === subject.id);
        const b = loaded.find((x) => x.id === github.id);
        if (a === undefined || b === undefined) throw new Error('not loaded');
        return {
          score: scorePair(a, b),
          sightings: a.observations.map((o) => o.verified),
          keys: await strongKeys(tx, subject.memberId),
          stored: (
            await tx
              .select({ verified: schema.observations.verified })
              .from(schema.observations)
              .where(sql`${schema.observations.identityId} = ${subject.id}`)
          ).map((r) => r.verified),
        };
      });
    }

    it('stops an old Vanilla sighting auto-linking when the connection does not trust it', async () => {
      const r = await scoreAgainstGithub('vanilla', { baseUrl: 'https://forum.example' });
      expect(r.score.rule).not.toBe('verified_email');
      expect(r.score.tier).toBe('probabilistic');
      expect(r.score.decision).toBe('review');
      expect(r.sightings).toEqual([false, false]);
      // Nothing was rewritten: the row still says what was recorded.
      expect(r.stored.sort()).toEqual([false, true]);
      // And the enrichment strong-key reader agrees.
      expect(r.keys.filter((k) => k.kind === 'email')).toEqual([]);
    });

    it('keeps auto-linking it when the connection trusts confirmed addresses', async () => {
      const r = await scoreAgainstGithub('vanilla', {
        baseUrl: 'https://forum.example',
        trustEmailConfirmed: true,
      });
      expect(r.score.rule).toBe('verified_email');
      expect(r.score.decision).toBe('auto');
      expect(r.keys.filter((k) => k.kind === 'email')).toHaveLength(1);
    });

    for (const [kind, config] of [
      ['github', {}],
      ['slack', { connector: 'slack', teamId: 'T0123' }],
      ['discourse', { baseUrl: 'https://forum.example' }],
    ] as const) {
      it(`leaves ${kind} sightings as they were recorded`, async () => {
        const r = await scoreAgainstGithub(kind, config, VERIFIED);
        expect(r.sightings).toEqual([true]);
        expect(r.score.rule).toBe('verified_email');
        expect(r.score.decision).toBe('auto');
        expect(r.keys.filter((k) => k.kind === 'email')).toHaveLength(1);
      });
    }

    /**
     * Every SQL reader of `observations.verified` reads it through
     * `verifiedSightingSql`, and that predicate must say what the loader says.
     * One table of connections and sightings, both rules, every row.
     */
    it('gives the SQL predicate and the loader the same answer on every sighting', async () => {
      const result = await t.db.tenant(ws, async (tx) => {
        const configs: [Kind, Record<string, unknown>][] = [
          ['vanilla', {}],
          ['vanilla', { trustEmailConfirmed: false }],
          ['vanilla', { trustEmailConfirmed: 'true' }],
          ['vanilla', { trustEmailConfirmed: 1 }],
          ['vanilla', { trustEmailConfirmed: true }],
          ['github', {}],
          ['slack', { teamId: 'T1' }],
          ['discourse', {}],
          ['csv', {}],
          ['slack', { connector: 'slack-export' }],
          ['slack', {}],
          ['slack', { connector: 'slack' }],
        ];
        const ids: string[] = [];
        for (const [kind, config] of configs) {
          const acct = await account(tx, kind, config, [
            { verified: true, at: '2026-01-01T00:00:00Z' },
            { verified: false, at: '2026-02-01T00:00:00Z' },
            { verified: true, at: '2026-01-01T00:00:00Z', field: 'commit_email' },
            { verified: true, at: '2026-01-01T00:00:00Z', field: 'xref' },
          ]);
          ids.push(acct.id);
        }
        const rows = await verifiedRows(tx, sql`o.identity_id in (${inList(ids)})`);
        const loaded = await loadIdentities(tx, ids);
        const fromLoader = new Map<string, boolean>();
        for (const identity of loaded)
          for (const o of identity.observations) fromLoader.set(o.id ?? '', o.verified);
        return { rows, fromLoader };
      });
      expect(result.rows).toHaveLength(12 * 4);
      for (const r of result.rows) {
        expect(r.ok, r.id).toBe(result.fromLoader.get(r.id));
      }
      // The table exercises both answers.
      expect(result.rows.some((r) => r.ok)).toBe(true);
      // Trusted connections 3 each (trusted Vanilla, GitHub, Discourse, CSV, the
      // Slack Web API), untrusted Vanilla 1, a Slack export 2 — its old verified
      // email is superseded by the newer unverified re-read. A `slack` row with no
      // selector is a legacy export row.
      expect(result.rows.filter((r) => r.ok)).toHaveLength(5 * 3 + 4 * 1 + 3 * 2);
    });

    /**
     * A Slack export decides verification per account at ingest, from fields
     * of users.json an observation does not keep, so it cannot be re-decided
     * from configuration. For such a source the newest sighting of an address
     * on an identity is the connector's current answer: an unverified re-read
     * supersedes an older verified sighting. Other sources are unchanged.
     */
    for (const [label, config] of [
      ['an export connection', { connector: 'slack-export' }],
      ['a legacy export row with no selector', {}],
    ] as const) {
      it(`lets a newer unverified re-read on ${label} supersede an old verified sighting`, async () => {
        const r = await scoreAgainstGithub('slack', config);
        expect(r.sightings).toEqual([false, false]);
        expect(r.score.rule).not.toBe('verified_email');
        expect(r.keys.filter((k) => k.kind === 'email')).toEqual([]);
      });
    }

    it('keeps a Slack export sighting verified when the newest re-read still says so', async () => {
      const r = await scoreAgainstGithub('slack', { connector: 'slack-export' }, [
        { verified: false, at: '2026-01-01T00:00:00Z' },
        { verified: true, at: '2026-10-05T00:00:00Z' },
      ]);
      expect(r.score.rule).toBe('verified_email');
      expect(r.keys.filter((k) => k.kind === 'email')).toHaveLength(1);
    });

    it('lets a re-import stamped with the same profile time supersede the import it corrects', async () => {
      // A Slack export stamps a sighting with the profile's own `updated` time,
      // so re-importing an unchanged profile carries the same instant. The
      // re-import is a later transaction: `created_at` breaks the tie.
      const at = '2026-03-01T00:00:00Z';
      const subject = await t.db.tenant(ws, (tx) =>
        account(tx, 'slack', { connector: 'slack-export' }, [{ verified: true, at }]),
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      const result = await t.db.tenant(ws, async (tx) => {
        const [run] = await tx
          .select({ id: schema.ingestRuns.id })
          .from(schema.ingestRuns)
          .where(sql`${schema.ingestRuns.connectionId} = ${subject.connectionId}`);
        await tx.insert(schema.observations).values({
          identityId: subject.id,
          field: 'email',
          value: 'ada@example.com',
          valueNorm: 'ada@example.com',
          verified: false,
          observedAt: new Date(at),
          ingestRunId: run?.id as string,
        });
        const [loaded] = await loadIdentities(tx, [subject.id]);
        const rows = await verifiedRows(tx, sql`o.identity_id = ${subject.id}`);
        return { loaded: loaded?.observations.map((o) => o.verified), sql: rows.map((r) => r.ok) };
      });
      expect(result.loaded).toEqual([false, false]);
      expect(result.sql).toEqual([false, false]);
    });

    /**
     * Postgres keeps microseconds; a JavaScript `Date` keeps milliseconds.
     * The loader must preserve the SQL ordering of sightings a few
     * microseconds apart, both for `created_at` ties at one `observed_at`
     * and for distinct `observed_at` values. Otherwise it could retain a
     * verified sighting that SQL correctly treats as superseded.
     */
    it('agrees with SQL on sightings microseconds apart', async () => {
      const result = await t.db.tenant(ws, async (tx) => {
        const one = await account(tx, 'slack', { connector: 'slack-export' }, []);
        const two = await account(tx, 'slack', { connector: 'slack-export' }, []);
        const runOf = async (connectionId: string) =>
          (
            await tx
              .select({ id: schema.ingestRuns.id })
              .from(schema.ingestRuns)
              .where(sql`${schema.ingestRuns.connectionId} = ${connectionId}`)
          )[0]?.id as string;
        const at = new Date('2026-03-01T00:00:00Z');
        const sighting = (identityId: string, run: string, verified: boolean) => ({
          identityId,
          field: 'email' as const,
          value: 'ada@example.com',
          valueNorm: 'ada@example.com',
          verified,
          observedAt: at,
          ingestRunId: run,
        });
        // One statement: verified first, then unverified, at one observed_at.
        const run1 = await runOf(one.connectionId);
        await tx
          .insert(schema.observations)
          .values([sighting(one.id, run1, true), sighting(one.id, run1, false)]);
        // Two observed_at values 100 microseconds apart, the unverified one later.
        const run2 = await runOf(two.connectionId);
        await tx.execute(sql`insert into ${schema.observations}
            (identity_id, field, value, value_norm, verified, observed_at, ingest_run_id)
          values (${two.id}, 'email', 'ada@example.com', 'ada@example.com', true,
                  '2026-03-01T00:00:00.000100Z', ${run2}),
                 (${two.id}, 'email', 'ada@example.com', 'ada@example.com', false,
                  '2026-03-01T00:00:00.000200Z', ${run2})`);
        const loaded = await loadIdentities(tx, [one.id, two.id]);
        const rows = await verifiedRows(tx, sql`o.identity_id in (${one.id}, ${two.id})`);
        const fromLoader = new Map<string, boolean>();
        for (const identity of loaded)
          for (const o of identity.observations) fromLoader.set(o.id ?? '', o.verified);
        return { rows, fromLoader };
      });
      expect(result.rows).toHaveLength(4);
      for (const r of result.rows) expect(result.fromLoader.get(r.id), r.id).toBe(r.ok);
      expect(result.rows.every((r) => !r.ok)).toBe(true);
    });

    it('leaves the Slack Web API reading every sighting as recorded', async () => {
      const r = await scoreAgainstGithub('slack', { connector: 'slack', teamId: 'T1' });
      expect(r.sightings).toEqual([true, false]);
      expect(r.score.rule).toBe('verified_email');
    });

    it('does not make somebody team on an address an untrusted source verified', async () => {
      const found = await t.db.tenant(ws, async (tx) => {
        await setWorkspaceSettings(tx, { teamDomains: ['example.com'] });
        const untrusted = await account(tx, 'vanilla', {}, VERIFIED);
        const trusted = await account(tx, 'vanilla', { trustEmailConfirmed: true }, VERIFIED);
        const settings = {
          teamDomains: ['example.com'],
        } as unknown as Parameters<typeof isTeamMemberSetSql>[0];
        const team = await teamMemberIds(tx, [untrusted.memberId, trusted.memberId]);
        const ask = async (expr: ReturnType<typeof isTeamMemberSql>) =>
          (
            await tx.execute<{ id: string; team: boolean }>(
              sql`select m.id, ${expr} as team from ${schema.members} m
                  where m.id in (${inList([untrusted.memberId, trusted.memberId])})`,
            )
          ).rows;
        await setWorkspaceSettings(tx, { teamDomains: [] });
        return {
          untrusted: untrusted.memberId,
          trusted: trusted.memberId,
          team,
          correlated: await ask(isTeamMemberSql(settings)),
          set: await ask(isTeamMemberSetSql(settings)),
        };
      });
      expect(found.team.has(found.untrusted)).toBe(false);
      expect(found.team.has(found.trusted)).toBe(true);
      for (const rows of [found.correlated, found.set]) {
        const byId = new Map(rows.map((r) => [r.id, r.team]));
        expect(byId.get(found.untrusted)).toBe(false);
        expect(byId.get(found.trusted)).toBe(true);
      }
    });

    it('classifies exact staff domains across stored DNS separators in every reader', async () => {
      const workspace = await seedWorkspace(t.system);
      const expected = await t.db.tenant(workspace, async (tx) => {
        await setWorkspaceSettings(tx, { teamDomains: ['Acme。jp', 'acme.jp.', '例え｡テスト'] });
        const settings = await getWorkspaceSettings(tx);
        expect(settings.teamDomains).toEqual(['acme.jp', '例え.テスト']);
        // Retained settings can contain alternate separators beside an ASCII dot.
        await tx.execute(
          sql`update workspace_settings set team_domains = ARRAY['acme.jp｡', 'acme.jp', '例え.テスト｡']`,
        );
        const rows = new Map<string, boolean>();
        for (const [domain, verified, trusts, staff] of [
          ['acme.jp', true, true, true],
          ['acme。jp', true, true, true],
          ['ACME．JP｡', true, true, true],
          ['例え。テスト.', true, true, true],
          ['xn--r8jz45g.xn--zckzah', true, true, false],
          ['acme.jp', false, true, false],
          ['acme。jp', true, false, false],
          ['mail.acme｡jp', true, true, false],
          ['acme.jp。。', true, true, false],
        ] as const) {
          const member = await account(tx, 'vanilla', { trustEmailConfirmed: trusts }, [
            { at: '2026-01-01T00:00:00Z', verified, email: `ada@${domain}` },
          ]);
          rows.set(member.memberId, staff);
        }
        const ids = [...rows.keys()];
        const legacy = await getWorkspaceSettings(tx);
        expect(legacy.teamDomains).toEqual(settings.teamDomains);
        expect(await teamMemberIds(tx, ids)).toEqual(new Set(ids.filter((id) => rows.get(id))));
        for (const expr of [isTeamMemberSql(legacy), isTeamMemberSetSql(legacy)]) {
          const found = await tx.execute<{ id: string; staff: boolean }>(
            sql`select m.id, ${expr} as staff from members m`,
          );
          expect(new Map(found.rows.map((row) => [row.id, row.staff]))).toEqual(rows);
        }
        return rows;
      });
      const found = await t.db.analyst(workspace, (tx) =>
        tx.execute<{ id: string; staff: boolean }>(
          sql`select member_id as id, is_team as staff from analytics.members`,
        ),
      );
      expect(new Map(found.rows.map((row) => [row.id, row.staff]))).toEqual(expected);
    });
  },
);
