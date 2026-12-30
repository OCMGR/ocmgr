/**
 * A Common Room migration in a random-order world: pages that are read slowly,
 * fail and are sent again, runs that are cancelled, resumed and started over,
 * while the people being imported are merged, split and erased.
 */
import { randomUUID } from 'node:crypto';
import type { TenantDb, TenantTx } from '@ocmgr/db';
import type { TestDatabase } from '../../db/test/harness.js';
import { MigrationSourceError } from '../src/errors.js';
import { migrationAccountKey } from '../src/migration/normalize.js';
import {
  changeMigrationState,
  migrationHash,
  stageMigrationPage,
  startMigration,
} from '../src/migration/state.js';
import {
  type MigrationDataset,
  type MigrationPage,
  MigrationRecord,
} from '../src/migration/types.js';
import { runMigrationStep } from '../src/migration/worker.js';

const DATASETS = ['tags', 'contacts', 'memberships', 'activities'] as const;
type Dataset = (typeof DATASETS)[number];
const ROOM = 'room';
const CLEARED = /^Staged page expired or was erased/;

interface Contact {
  id: string;
  aliases: string[];
  token: string;
  accounts: { provider: string; id: string; handle: string }[];
  tagged: boolean;
}
interface Run {
  id: string;
  /** What Common Room held when it started: every page it will ever serve. */
  pages: Map<string, MigrationPage>;
}
type Named = { name: string; run: () => Promise<unknown> };

export class MigrationDesk {
  private readonly contacts: Contact[] = [];
  /** Every contact that was ever there, also those joined to another since. */
  private readonly seen: Contact[] = [];
  private readonly activities: { id: string; contact: string }[] = [];
  private readonly runs: Run[] = [];
  private connection = '';
  private readonly transport: 'rest' | 'bundle';
  private serial = 0;
  /** A contact was taken into another: what each says no longer lines up by id. */
  private joined = false;

  constructor(
    private readonly db: TenantDb,
    private readonly superuser: TestDatabase['superuser'],
    private readonly ws: string,
    private readonly tag: string,
    private readonly random: () => number,
    /** Lets others act, and says whether anything may go wrong. */
    private readonly turn: () => Promise<boolean>,
  ) {
    this.transport = random() < 0.6 ? 'rest' : 'bundle';
    for (let n = 0; n < 3 + Math.floor(random() * 3); n++) this.arrive();
  }

  private tenant<T>(fn: (tx: TenantTx) => Promise<T>): Promise<T> {
    return this.db.tenant(this.ws, fn);
  }
  private async rows<T extends object>(text: string, ...values: unknown[]): Promise<T[]> {
    return (await this.superuser.query<T>(text, [this.ws, ...values])).rows;
  }
  private pick<T>(from: readonly T[]): T {
    return from[Math.floor(this.random() * from.length)] as T;
  }

  async open(connection: string): Promise<void> {
    this.connection = connection;
    await this.superuser.query(`update connections set config = $2 where id = $1`, [
      connection,
      { connector: 'commonroom', sourceWorkspace: ROOM },
    ]);
  }

  // -- what Common Room holds -----------------------------------------------

  private arrive(): void {
    const n = this.seen.length;
    const id = `contact-${this.tag}-${this.serial++}`;
    const contact: Contact = {
      id,
      aliases: [],
      token: `zq${this.tag}r${n}z`,
      accounts: Array.from({ length: Math.floor(this.random() * 3) }, (_, at) => ({
        provider: at ? 'github' : 'slack',
        id: `acct-${this.tag}-${n}-${at}`,
        handle: `zq${this.tag}r${n}a${at}z`,
      })),
      tagged: this.random() < 0.4,
    };
    this.contacts.push(contact);
    this.seen.push(contact);
    for (let a = 0; a < Math.floor(this.random() * 4); a++) this.act(id);
  }
  private act(contact: string): void {
    this.activities.push({ id: `room-${this.tag}-${this.serial++}`, contact });
  }

  /** Between runs the community goes on, and Common Room joins two contacts. */
  private change(): void {
    if (this.random() < 0.5) this.arrive();
    if (this.random() < 0.7) this.act(this.pick(this.contacts).id);
    if (this.contacts.length > 2 && this.random() < 0.4) {
      const [gone] = this.contacts.splice(Math.floor(this.random() * this.contacts.length), 1);
      const into = this.pick(this.contacts);
      if (gone === undefined) return;
      into.aliases.push(gone.id, ...gone.aliases);
      for (const activity of this.activities)
        if (activity.contact === gone.id) activity.contact = into.id;
      this.joined = true;
    }
  }

  private records(dataset: Dataset): MigrationRecord[] {
    const extractedAt = '2026-09-01T00:00:00.000Z';
    const record = (fields: object) =>
      MigrationRecord.parse({ version: 1, dataset, extractedAt, ...fields });
    switch (dataset) {
      case 'tags':
        return [record({ id: 'tag-1', name: 'ambassador' })];
      case 'contacts':
        return this.contacts.map((c, n) =>
          record({
            id: c.id,
            aliases: c.aliases,
            name: `Name ${c.token}`,
            // Two of them share an address, as one person's two contacts do.
            emails: [
              `${c.token}@room${this.tag}.example`,
              ...(n < 2 ? [`both@room${this.tag}.example`] : []),
            ],
            accounts: c.accounts,
            attributes: { title: `Title ${c.token}`, company: `Co ${c.token}` },
            customFields: { plan: `Plan ${c.token}` },
            tags: c.tagged ? ['vip'] : [],
          }),
        );
      case 'memberships':
        return this.contacts
          .filter((c) => c.tagged)
          .map((c) =>
            record({
              id: `${c.id}:tag-1`,
              contactId: c.id,
              membership: { kind: 'tag', targetId: 'tag-1' },
            }),
          );
      case 'activities':
        return this.activities.map((a) =>
          record({
            id: a.id,
            contactId: a.contact,
            activityType: 'message',
            provider: 'slack',
            occurredAt: '2026-08-01T00:00:00.000Z',
            url: `https://x.example/${a.id}`,
          }),
        );
    }
  }

  private snapshot(): Run['pages'] {
    const pages: Run['pages'] = new Map();
    for (const dataset of DATASETS) {
      const records = this.records(dataset);
      for (let at = 0; at === 0 || at < records.length; at += 2)
        pages.set(`${dataset} ${at || null}`, {
          records: records.slice(at, at + 2),
          nextCursor: at + 2 < records.length ? String(at + 2) : null,
          total: records.length,
          rejected: 0,
          warnings: [],
        });
    }
    return pages;
  }

  // -- operations -----------------------------------------------------------

  private async start(): Promise<unknown> {
    if (this.runs.length) this.change();
    const run: Run = { id: randomUUID(), pages: this.snapshot() };
    const ask = () =>
      this.tenant((tx) =>
        startMigration(tx, {
          connectionId: this.connection,
          sourceWorkspace: ROOM,
          datasets: DATASETS.map((dataset) => ({ dataset, transport: this.transport })),
          requestId: run.id,
        }),
      );
    // The caller sends it again when no answer comes.
    this.runs.push(run);
    const [first, again] = await Promise.allSettled([
      ask(),
      ...(this.random() < 0.4 ? [ask()] : []),
    ]);
    if (first?.status === 'rejected' && again?.status !== 'fulfilled') {
      throw first.reason;
    }
    return undefined;
  }

  private stage(run: Run, key: string): Promise<unknown> {
    const [dataset, cursor] = key.split(' ') as [MigrationDataset, string];
    const page = run.pages.get(key) as MigrationPage;
    return this.tenant((tx) =>
      stageMigrationPage(tx, {
        id: run.id,
        dataset,
        cursor: cursor === 'null' ? null : cursor,
        page,
      }),
    );
  }

  private step(id: string) {
    const run = this.runs.find((r) => r.id === id) as Run;
    return runMigrationStep(this.db, this.ws, id, async () => ({
      transport: 'rest',
      workspace: async () => ROOM,
      page: async (dataset, cursor) => {
        const trouble = (await this.turn()) ? this.random() : 1;
        if (trouble < 0.08) throw new MigrationSourceError('network');
        if (trouble < 0.13) throw new MigrationSourceError('rate_limit', 2);
        if (trouble < 0.17) throw new MigrationSourceError('auth');
        await this.turn();
        return run.pages.get(`${dataset} ${cursor}`) as MigrationPage;
      },
    }));
  }

  private live() {
    return this.rows<{ id: string; status: string; error: string | null }>(
      `select id, status, error from migration_runs where workspace_id = $1
       and status in ('pending', 'running', 'needs_reauth', 'failed')`,
    );
  }

  /** Waits end: a retry is due, and a dead worker's page may be taken again. */
  private wait(): Promise<unknown> {
    return this.rows(
      `update migration_runs set next_attempt_at = now() - interval '1 minute',
         lease_until = lease_until - interval '1 hour'
       where workspace_id = $1 and status in ('pending', 'running')`,
    );
  }

  /** The next thing somebody, or the worker, does about the migration. */
  async op(): Promise<Named> {
    await this.wait();
    const [now] = await this.live();
    if (now === undefined) return { name: 'migrate: start', run: () => this.start() };
    const { id } = now;
    const run = this.runs.find((r) => r.id === id) as Run;
    const what = this.random();
    if (what < 0.08)
      return {
        name: 'migrate: cancel',
        run: () => this.tenant((tx) => changeMigrationState(tx, id, 'cancel')),
      };
    if (what < 0.16 || now.status === 'needs_reauth' || now.status === 'failed')
      return {
        name: 'migrate: resume',
        run: () => this.tenant((tx) => changeMigrationState(tx, id, 'resume')),
      };
    if (this.transport === 'bundle' && what < 0.5) {
      const keys = [...run.pages.keys()];
      const from = Math.floor(this.random() * keys.length);
      return {
        name: 'migrate: send pages',
        run: async () => {
          for (const key of [...keys.slice(from), ...keys.slice(0, from)])
            await this.stage(run, key);
        },
      };
    }
    const pages = 1 + Math.floor(this.random() * 4);
    return {
      name: `migrate: worker (${pages})`,
      run: async () => {
        for (let n = 0; n < pages; n++) if ((await this.step(id)).status !== 'processed') return;
      },
    };
  }

  /** Whoever runs the import sees it through, starting over when it says to. */
  async finish(bad: (rule: string, detail: unknown) => void, stopped: boolean): Promise<void> {
    if (this.runs.length === 0) return;
    for (let round = 0; round < 120; round++) {
      const [now] = await this.live();
      if (now === undefined) {
        const [done] = await this.rows(
          `select 1 from migration_runs where workspace_id = $1 and status = 'ready'`,
        );
        const last = await this.rows<{ status: string }>(
          `select status from migration_runs where workspace_id = $1 and id = $2`,
          this.runs.at(-1)?.id,
        );
        // Now and then it is all imported once more, for what has changed since.
        const again = this.runs.length < 3 && this.random() < 0.4;
        if (done && last[0]?.status === 'ready' && !again) return;
        await this.start();
        continue;
      }
      const run = this.runs.find((r) => r.id === now.id) as Run;
      if (now.status === 'failed' && CLEARED.test(now.error ?? '')) {
        await this.tenant((tx) => changeMigrationState(tx, now.id, 'cancel'));
        continue;
      }
      if (now.status === 'failed' && !stopped) bad('MG-3 an import gave up', now);
      if (now.status === 'failed' || now.status === 'needs_reauth')
        await this.tenant((tx) => changeMigrationState(tx, now.id, 'resume'));
      if (this.transport === 'bundle')
        for (const key of run.pages.keys()) await this.stage(run, key);
      await this.wait();
      while ((await this.step(now.id)).status === 'processed');
    }
    bad('MG-3 an import never ends', await this.live());
  }

  // -- rules ----------------------------------------------------------------

  /** Everything Common Room said about somebody, by the account that carries it. */
  tokens(): { external: string; token: string }[] {
    return this.seen.flatMap((c) => [
      { external: `contact:${migrationHash(c.id)}`, token: c.token },
      ...c.accounts.map((a) => ({ external: migrationAccountKey(c.id, a), token: a.handle })),
    ]);
  }

  async check(
    erased: ReadonlySet<string>,
    regrouped: boolean,
    bad: (rule: string, detail: unknown) => void,
  ): Promise<void> {
    if (this.runs.length === 0) return;
    const accounts = await this.rows<{ id: string; member_id: string; external_id: string }>(
      `select id, member_id, external_id from identities where workspace_id = $1 and connection_id = $2`,
      this.connection,
    );
    const of = (external: string) => accounts.find((a) => a.external_id === external);
    const facts = await this.rows<{ identity_id: string; field: string; value: string | null }>(
      `select o.identity_id, o.field::text as field, o.value from observations o
       join identities i on i.id = o.identity_id
       where o.workspace_id = $1 and i.connection_id = $2`,
      this.connection,
    );
    const forgotten = new Set(
      (
        await this.rows<{ key: string }>(
          `select external_key as key from migration_records
           where workspace_id = $1 and redacted_at is not null`,
        )
      ).map((row) => row.key),
    );
    const key = (dataset: string, id: string) => migrationHash(JSON.stringify([dataset, id]));
    const held = new Map(
      (
        await this.rows<{ external_id: string; n: number }>(
          `select external_id, count(*)::int as n from activity_events
           where workspace_id = $1 and connection_id = $2 group by 1`,
          this.connection,
        )
      ).map((row) => [row.external_id, row.n]),
    );
    for (const c of this.contacts) {
      const ids = [c.id, ...c.aliases];
      if (ids.some((id) => forgotten.has(key('contacts', id)))) continue;
      const anchor = of(`contact:${migrationHash(c.id)}`);
      if (anchor === undefined) {
        bad('MG-1 a contact was not imported', c);
        continue;
      }
      if (erased.has(anchor.member_id)) bad('MG-2 an erased contact can come back', c);
      const said = facts.filter((f) => f.identity_id === anchor.id);
      for (const value of [`Name ${c.token}`, `${c.token}@room${this.tag}.example`])
        if (!said.some((f) => f.value === value)) bad('MG-1 a contact lost a value', { c, value });
      for (const a of c.accounts) {
        const child = of(migrationAccountKey(c.id, a));
        if (child === undefined) bad('MG-1 a contact’s account was not imported', { c, a });
        else if (!regrouped && !this.joined && child.member_id !== anchor.member_id)
          bad('MG-1 a contact’s account is on another member', { c, a });
      }
    }
    for (const a of this.activities) {
      const n = held.get(`activity:${migrationHash(a.id)}`) ?? 0;
      if (n > 1) bad('MG-1 an activity was imported twice', a);
      const contact = this.contacts.find((c) => c.id === a.contact) as Contact;
      const gone =
        forgotten.has(key('activities', a.id)) ||
        [contact.id, ...contact.aliases].some((id) => forgotten.has(key('contacts', id)));
      if (n === 0 && !gone) bad('MG-1 an activity was not imported', a);
    }
    // MG-2: only an erasure of theirs may forget a contact.
    for (const c of this.seen) {
      if (!forgotten.has(key('contacts', c.id))) continue;
      const theirs = this.tokensOf(c).map(of);
      if (!theirs.some((a) => a && erased.has(a.member_id)))
        bad('MG-2 somebody else’s contact was forgotten', c);
    }
    for (const row of await this.rows(
      `select r.id, r.status, i.status as import, s.dataset, s.status as stream, s.total, s.retrieved
       from migration_runs r join ingest_runs i on i.id = r.ingest_run_id
       join migration_streams s on s.run_id = r.id
       where r.workspace_id = $1 and (
         i.status::text <> case r.status when 'ready' then 'succeeded' else 'failed' end
         or r.status = 'ready' and (s.status <> 'complete' or s.total <> s.retrieved))`,
    ))
      bad('MG-3 a run does not add up', row);
    for (const row of await this.rows(
      `select l.id, l.created_at, r.removed_at from links l join links r
         on r.workspace_id = l.workspace_id and r.a_identity_id = l.a_identity_id
        and r.b_identity_id = l.b_identity_id and r.removed_at < l.created_at
       where l.workspace_id = $1 and l.method = 'import' and l.created_by_type = 'import'`,
    ))
      bad('MG-4 an import joined what somebody had taken apart', row);
  }
  private tokensOf(c: Contact): string[] {
    return [
      `contact:${migrationHash(c.id)}`,
      ...c.accounts.map((a) => migrationAccountKey(c.id, a)),
    ];
  }

  async imported(): Promise<Record<string, number>> {
    const rows = await this.rows<{ what: string; n: number }>(
      `select 'run ' || status as what, count(*)::int as n from migration_runs
         where workspace_id = $1 group by 1
       union all select dataset || ' ' || status, count(*)::int from migration_records
         where workspace_id = $1 group by 1`,
    );
    return Object.fromEntries(rows.map((row) => [row.what, row.n]));
  }
}
