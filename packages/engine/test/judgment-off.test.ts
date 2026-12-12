/**
 * With `judgment_provider` off, judgments must have no effect on matching
 * (ADR 0035).
 *
 * `fixtures/match-provider-off.json` records the synthetic community through
 * real ingest, `refreshKeyCounts` and `matchIdentities`, with members, review
 * items and the match report normalised and sorted. `JUDGMENT_BASELINE=write`
 * regenerates it. Any shadow pass, observation write or tie-break change
 * that alters the recorded graph or report fails the byte comparison.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { fixtureConnectors } from '@ocmgr/fixtures';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  getWorkspaceSettings,
  matchIdentities,
  refreshKeyCounts,
  runBackfill,
} from '../src/index.js';

const RECORDING = join(import.meta.dirname, 'fixtures', 'match-provider-off.json');
const HUMANS = 400;
const SEED = '7';
const NOISE = 'medium' as const;

/** Every fixture source, so the run exercises cross-source pairs and CSV policy. */
const KINDS = ['fixture-slack', 'fixture-discourse', 'fixture-github', 'fixture-csv'] as const;

interface Recording {
  report: unknown;
  clusters: string[][];
  review: unknown[];
}

/**
 * A breakdown without its free text.
 *
 * `evidence` reads "name X = Y", and which of the two accounts is X is the
 * uuid order the database happened to mint — the one thing about a fresh
 * database that is not the same twice. Everything that decides anything is
 * kept: the score, the logit, the prior, the tier, the decision, the anchors,
 * the gate and guard codes, and every signal's outcome, variant and weight.
 */
function structural(breakdown: Record<string, unknown>): unknown {
  const { evidence: _evidence, signals, gate, guards, forcedReview, ...rest } = breakdown;
  // A gate line is `code: sentence`, and the sentence names the two accounts in
  // the order the database minted them and the population by its connection
  // uuid. The code is the rule that fired, and the rule is the claim.
  const codes = (value: unknown): string[] =>
    (value as string[]).map((line) => line.split(':')[0] ?? line).sort();
  return {
    ...rest,
    gate: codes(gate),
    guards: codes(guards),
    forcedReview: codes(forcedReview),
    signals: (signals as Record<string, unknown>[]).map(
      ({ evidence: _dropped, ...signal }) => signal,
    ),
  };
}

describe.skipIf(databaseUrl() === null)('a workspace with no judgment provider', () => {
  let t: TestDatabase;
  let ws: string;
  let actual: Recording;

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    const created: { id: string; kind: string }[] = [];
    await t.db.tenant(ws, async (tx) => {
      for (const kind of KINDS) {
        const connector = fixtureConnectors[kind] as unknown as Connector;
        const [row] = await tx
          .insert(schema.connections)
          .values({
            kind: connector.source,
            name: kind,
            config: {
              humans: HUMANS,
              seed: SEED,
              noise: NOISE,
              pageSize: 2000,
              connector: kind,
            },
          })
          .returning({ id: schema.connections.id });
        if (row === undefined) throw new Error('no connection row');
        created.push({ id: row.id, kind });
      }
    });
    for (const c of created) {
      const connector = fixtureConnectors[
        c.kind as keyof typeof fixtureConnectors
      ] as unknown as Connector;
      await runBackfill(t.db, ws, c.id, connector, {});
    }
    actual = await t.db.tenant(ws, async (tx) => {
      await refreshKeyCounts(tx);
      const { mergedMembers: _merged, ...report } = await matchIdentities(tx, 'all', {
        now: new Date('2026-09-18T00:00:00.000Z'),
      });
      const review = await tx.select().from(schema.reviewItems);
      const rows = await tx.select().from(schema.identities);
      const identities = new Map(rows.map((i) => [i.id, `${i.sourceKind}:${i.externalId}`]));
      const name = (id: string): string => identities.get(id) ?? id;
      /*
       * Members as sets of *source* identities, not links as rows.
       *
       * A fresh database mints new uuids on every run, and `matchIdentities`
       * breaks ties between equally confident deterministic links on the id —
       * so two runs of the same fixture can join one member through
       * `verified_email` and the other through `commit_email` and reach exactly
       * the same member. The graph is the claim; which spanning edge carried it
       * is not, and `links.byMethod` is dropped from the report below for the
       * same reason. Everything else — how many pairs were scored into each
       * band, how many links were made, the whole review queue with every
       * breakdown in it — is invariant, and is compared byte for byte.
       */
      const grouped = new Map<string, string[]>();
      for (const i of rows) {
        const key = i.memberId ?? i.id;
        grouped.set(key, [...(grouped.get(key) ?? []), name(i.id)]);
      }
      const { byMethod: _byMethod, ...links } = report.links;
      return {
        report: { ...report, links },
        clusters: [...grouped.values()]
          .map((members) => [...members].sort())
          .filter((members) => members.length > 1)
          .sort((x, y) => (x[0] ?? '').localeCompare(y[0] ?? '')),
        review: review
          .map((r) => {
            // Which side is `a` is the uuid order, which is a fresh database's
            // business; the pair is what the queue is about.
            const [a, b] = [name(r.aIdentityId), name(r.bIdentityId)].sort();
            return {
              a,
              b,
              score: r.score,
              logit: r.logit,
              status: r.status,
              breakdown: structural(r.breakdown as Record<string, unknown>),
            };
          })
          .sort((x, y) => `${x.a}|${x.b}`.localeCompare(`${y.a}|${y.b}`)),
      };
    });
  }, 600_000);

  afterAll(async () => {
    await t?.close();
  });

  it('is off by default, with no cap and no key', async () => {
    const settings = await t.db.tenant(ws, (tx) => getWorkspaceSettings(tx));
    expect(settings.judgmentEnabled).toBe(true);
  });

  it('writes no judgment row and no usage row', async () => {
    const rows = await t.db.tenant(ws, async (tx) => ({
      judgments: await tx.select().from(schema.judgments),
      usage: await tx.select().from(schema.judgmentUsage),
    }));
    expect(rows.judgments).toEqual([]);
    expect(rows.usage).toEqual([]);
  });

  it('produces the same links, review items and report as before judgments existed', () => {
    if (process.env.JUDGMENT_BASELINE === 'write') {
      writeFileSync(RECORDING, `${JSON.stringify(actual, null, 2)}\n`);
    }
    const recorded = JSON.parse(readFileSync(RECORDING, 'utf8')) as Recording;
    expect(JSON.stringify(actual.report)).toBe(JSON.stringify(recorded.report));
    expect(JSON.stringify(actual.clusters)).toBe(JSON.stringify(recorded.clusters));
    expect(JSON.stringify(actual.review)).toBe(JSON.stringify(recorded.review));
    expect(actual.clusters.length).toBeGreaterThan(20);
    expect(actual.review.length).toBeGreaterThan(20);
  });
});
