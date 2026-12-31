/**
 * Enrichment in a random-order world: a provider that is slow, refuses, drops
 * its answers and charges for each one, asked by hand and by itself while the
 * people it is asked about are merged, split and erased.
 */
import { schema, type TenantDb, type TenantTx } from '@ocmgr/db';
import { type EnrichmentAdapter, EnrichmentError } from '@ocmgr/enrichment-core';
import type { TestDatabase } from '../../db/test/harness.js';
import { setCredentials } from '../src/connections.js';
import { enrichmentJobs } from '../src/enrichment-jobs.js';
import { keyHash } from '../src/enrichment-state.js';
import { enrichMember, requestEnrichment } from '../src/index.js';
import { setWorkspaceSettings } from '../src/team.js';

const CAP = 12;

export class EnrichDesk {
  /** Answers the provider charged for. */
  private paid = 0;
  readonly jobs: ReturnType<typeof enrichmentJobs>;

  constructor(
    private readonly db: TenantDb,
    private readonly superuser: TestDatabase['superuser'],
    private readonly ws: string,
    private readonly random: () => number,
    /** Lets others act, and says whether anything may go wrong. */
    private readonly turn: () => Promise<boolean>,
  ) {
    this.jobs = enrichmentJobs([this.provider]);
  }

  private readonly provider: EnrichmentAdapter = {
    id: 'pdl',
    costRank: 10,
    keyKinds: ['email'],
    rateLimit: 100_000,
    fieldsReturned: ['title'],
    supports: (kind) => kind === 'email',
    verify: async () => true,
    lookup: async (key) => {
      const trouble = (await this.turn()) ? this.random() : 1;
      if (trouble < 0.1) throw new EnrichmentError('network');
      this.paid += 1;
      if (trouble < 0.16) throw new EnrichmentError('rate_limit', 429, 2);
      if (trouble < 0.2) throw new EnrichmentError('http', 500);
      await this.turn();
      if (trouble < 0.3) return null;
      // Whose address it was asked about is in everything it says.
      const value = `Enriched ${key.value.split('@')[0]}`;
      return { fragments: [{ field: 'title', value }] };
    },
  };

  private async rows<T extends object>(text: string, ...values: unknown[]): Promise<T[]> {
    return (await this.superuser.query<T>(text, [this.ws, ...values])).rows;
  }

  async open(): Promise<void> {
    await this.db.tenant(this.ws, async (tx: TenantTx) => {
      const [provider] = await tx
        .insert(schema.connections)
        .values({
          kind: 'enrichment',
          name: 'PDL',
          config: { connector: 'enrichment', provider: 'pdl' },
        })
        .returning({ id: schema.connections.id });
      await setCredentials(tx, provider?.id as string, { apiKey: 'fake-key' });
      await setWorkspaceSettings(tx, { enrichmentCaps: { pdl: CAP, apollo: 0 } });
    });
  }

  /** Somebody asks about one person: here and now, or for the queue to do. */
  ask(member: string, label: number): { name: string; run: () => Promise<unknown> } {
    return this.random() < 0.6
      ? {
          name: `enrich ${label}`,
          run: async () => {
            try {
              await enrichMember(this.db, this.ws, member, {
                manual: true,
                providers: [this.provider],
              });
            } catch (error) {
              // The command says so, and somebody asks again.
              if (!(error instanceof EnrichmentError)) throw error;
            }
          },
        }
      : {
          name: `enrich ${label} later`,
          run: () => requestEnrichment((fn) => this.db.tenant(this.ws, fn), { id: member }),
        };
  }

  /** What the minutely sweep would queue, and when it is due. */
  async waiting(now: Date): Promise<{ workspaceId: string; memberId: string; at: Date }[]> {
    const rows = await this.rows<{ member_id: string; at: Date }>(
      `select member_id, next_attempt_at as at from enrichment_requests
       where workspace_id = $1 and pending and next_attempt_at < $2 order by next_attempt_at, member_id`,
      new Date(now.getTime() + 86_400_000),
    );
    return rows.map((row) => ({ workspaceId: this.ws, memberId: row.member_id, at: row.at }));
  }

  /** EN-1 to EN-3. `gone` are the addresses only an erased person had. */
  async check(gone: string[], bad: (rule: string, detail: unknown) => void): Promise<void> {
    const [usage] = await this.rows<{ calls: number }>(
      'select coalesce(sum(calls), 0)::int as calls from enrichment_usage where workspace_id = $1',
    );
    if ((usage?.calls ?? 0) > CAP || this.paid > (usage?.calls ?? 0))
      bad('EN-1 paid lookups are not what was counted, or go past the cap', {
        paid: this.paid,
        counted: usage?.calls,
        cap: CAP,
      });
    for (const row of await this.rows(
      `select r.member_id, r.pending, r.last_status, r.next_attempt_at, r.manual, m.status
       from enrichment_requests r join members m on m.id = r.member_id
       where r.workspace_id = $1 and (r.pending or r.last_status = 'erased' and m.status = 'active')`,
    ))
      bad('EN-2 a lookup never got its answer', row);
    for (const row of await this.rows(
      'select provider, key_kind, result from enrichment_cache where workspace_id = $1 and key_hash = any($2::text[])',
      gone.map((value) => keyHash({ kind: 'email', value })),
    ))
      bad('EN-3 an answer about an erased person is kept', row);
  }

  async answered(): Promise<Record<string, number>> {
    const rows = await this.rows<{ status: string; n: number }>(
      `select coalesce(last_status, 'never') as status, count(*)::int as n from enrichment_requests
       where workspace_id = $1 group by 1`,
    );
    return {
      ...Object.fromEntries(rows.map((row) => [`request ${row.status}`, row.n])),
      'paid lookup': this.paid,
    };
  }
}
