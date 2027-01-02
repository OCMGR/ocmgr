/**
 * `ocmgr restore --decisions <archive> --into <url>`: put an hourly
 * decisions archive (`ocmgr-decisions-…`, ADR 0014) back on top of a database
 * that was restored from an earlier nightly dump.
 *
 * The hourly archive is data-only, and only of {@link DECISION_TABLES}. A plain
 * `pg_restore` of it into a restored database collides with every row the
 * nightly dump already brought back, and into an empty one it has nothing to
 * reference. The overlay reconciles it with the restored database.
 *
 * **The rule.** The overlay is valid only on a database that is entirely older
 * than the archive: the nightly dump it follows, freshly restored, with the
 * app stopped. On such a database the archive is the later truth, so it wins
 * for every decision row it holds, tombstones and un-tombstones alike. Nothing
 * row by row decides "which is newer": a hard delete has no stamp, an un-delete
 * looks older than the delete it reverses, and an erasure leaves rows with no
 * tombstone. So, in one transaction:
 *
 * 1. Stage every table in the archive in a temporary table shaped like the live
 *    one. Nothing in `public` changes while the archive is read, so an archive
 *    that is not a decisions archive (a full dump carries observations) or that
 *    names a column this database does not have is refused before any write.
 *    Before that, a database from an earlier release is migrated to this one,
 *    as its next start would do.
 * 2. Refuse, with no override, a database that holds any activity newer than
 *    the archive (its manifest's `startedAt`): an `audit_events` or
 *    `outbound_events` row created after it, in any workspace the archive
 *    holds (the audit rows of the member derivation this command runs
 *    itself aside). Every decision records an audit row and every label change an
 *    event; migrations write neither, so restoring and then migrating the
 *    nightly does not trip it. An archive with no manifest says nothing about
 *    when it was taken and is refused too.
 * 3. In foreign-key order, update every row whose values differ from the
 *    archive's and insert every row the database lacks, but only rows whose
 *    references resolve here. A member this database has merged into another
 *    is read as the member at the end of its `merged_into` chain, so a re-run
 *    after the member rebuild below changes nothing. Finished history
 *    ({@link HISTORY_ROWS}) keeps the member it describes. A row naming an identity, member or workspace
 *    the nightly dump never had (created after it, and re-created by the next
 *    backfill under another id) is *skipped* and counted.
 * 4. Never write a row about an erased person, whatever the archive says and
 *    independently of step 2: a staged row whose member or identity column
 *    ({@link ERASURE_COLUMNS}) names an identity or member this database's
 *    `member.redacted` audit rows erased, or a member merged into one, is not
 *    applied and is counted as `erased`.
 * 5. Never delete. A row the database has and the archive does not was removed
 *    between the nightly dump and the archive (an untag, say); it is counted as
 *    `notInArchive`, listed by key, and left alone (ground rule 2).
 *
 * Note revisions change only by erasure, and only the redactor may make that
 * change. Progress columns ({@link PROGRESS_COLUMNS}) describe walks the
 * nightly holds, not decisions, and are never written.
 *
 * Links are only half of a merge: `identities.member_id` is a cache of the
 * components the active links form, and the archive does not carry it. So once
 * the overlay commits, every workspace in the archive's links has that cache
 * checked against them and rebuilt where it differs (`rebuildMemberCache`,
 * the same derivation the cluster mutations maintain), which is what turns an
 * afternoon's restored merges into merged members. Profiles, organisations and
 * segments are derived from members and are rebuilt by `ocmgr profiles
 * rebuild` afterwards, once per workspace, which the report says.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  createDb,
  databaseClient,
  databasePool,
  REDACTOR_ROLE,
  rebuildMemberCache,
  runMigrations,
  schema,
} from '@ocmgr/db';
import {
  followJourneyAccounts,
  HELD_UNTIL_ACTIVE,
  ROUTING_RECONNECT_ERROR,
  ROUTING_RELEASED,
  STOPPED_DELIVERY,
  STOPPED_STATUSES,
  sendLabelsHome,
} from '@ocmgr/engine';
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import { CliError } from '../errors.js';
import { DECISION_TABLES, majorVersion, pgDumpConnection, toolVersion } from './backup.js';
import type { DumpSource } from './restore.js';

export interface DecisionTableReport {
  table: string;
  /** Rows in the archive. */
  inArchive: number;
  inserted: number;
  updated: number;
  unchanged: number;
  /** Archive rows whose references do not resolve in this database. */
  skipped: number;
  /** Rows this database has and the archive does not; left in place. */
  notInArchive: number;
  /**
   * The first {@link NOT_IN_ARCHIVE_SHOWN} of them, by key, so an operator can
   * reconcile what was removed after the nightly dump (an untag, the `team`
   * tag taken off somebody, a manual segment removal) by hand.
   */
  notInArchiveKeys: Record<string, unknown>[];
  /**
   * Archive rows about an erased person (a member or identity this database's
   * erasure audit rows name, or a member merged into one), never written.
   */
  erased: number;
}

export interface MembershipReport {
  workspaceId: string;
  repointed: number;
  createdMembers: number;
  tombstoned: number;
}

export interface DecisionOverlayResult {
  dryRun: boolean;
  tables: DecisionTableReport[];
  membership: MembershipReport[];
  /** Every workspace the archive holds decisions for. */
  workspaces: string[];
  /** What to run next, per workspace (`profiles rebuild` needs one). */
  next: string[];
}

/** How many keys of rows missing from the archive a report lists per table. */
export const NOT_IN_ARCHIVE_SHOWN = 50;

/** Ordered first whatever the foreign keys say; see {@link overlayOrder}. */
const FIRST = ['workspace_keys', 'vault_canary', 'negative_assertions'];
const CHUNK = 1000;

/**
 * Every column on a decision table that names a member or an identity: what
 * the erasure filter checks (step 4 of the header). The overlay test fails
 * when a decision table gains such a column and it is not listed here.
 */
export const ERASURE_COLUMNS: Readonly<
  Record<
    string,
    {
      members?: readonly string[];
      identities?: readonly string[];
      /** Only says where a row about somebody was first: never filtered or mapped. */
      writtenOn?: readonly string[];
    }
  >
> = {
  links: { identities: ['a_identity_id', 'b_identity_id'] },
  negative_assertions: { identities: ['a_identity_id', 'b_identity_id'] },
  profile_overrides: { members: ['member_id'] },
  review_items: { identities: ['a_identity_id', 'b_identity_id'] },
  member_tags: {
    members: ['member_id'],
    identities: ['origin_identity_id'],
    writtenOn: ['origin_member_id'],
  },
  segment_members: {
    members: ['member_id'],
    identities: ['origin_identity_id'],
    writtenOn: ['origin_member_id'],
  },
  segment_memberships: { members: ['member_id'] },
  member_custom_values: {
    members: ['member_id'],
    identities: ['origin_identity_id'],
    writtenOn: ['origin_member_id'],
  },
  notes: {
    members: ['member_id'],
    identities: ['origin_identity_id'],
    writtenOn: ['origin_member_id'],
  },
  label_duplicates: {
    members: ['member_id', 'from_member_id'],
    identities: ['origin_identity_id'],
  },
};

/**
 * Erase the revisions the archive has erased (body to null), as the redactor:
 * `note_revision_guard` lets nobody else change a revision, and a workspace's
 * rows are its own under the redactor's row-level security. Returns how
 * many it erased.
 */
async function eraseRevisions(
  client: pg.ClientBase,
  staged: string,
  samePk: string,
  ok: string,
  erases: string,
): Promise<number> {
  const { rows } = await client.query<{ id: string; workspace_id: string }>(
    `select t.id, t.workspace_id from public.note_revisions t join ${staged} s on ${samePk}
      where (${ok}) and ${erases}`,
  );
  const byWorkspace = new Map<string, string[]>();
  for (const row of rows)
    byWorkspace.set(row.workspace_id, [...(byWorkspace.get(row.workspace_id) ?? []), row.id]);
  let erased = 0;
  for (const [workspaceId, ids] of byWorkspace) {
    await client.query(`set local role ${REDACTOR_ROLE}`);
    await client.query('set local row_security = on');
    await client.query(`select set_config('app.workspace_id', $1, true)`, [workspaceId]);
    const result = await client.query(
      'update public.note_revisions set body = null where id = any($1::uuid[]) and body is not null',
      [ids],
    );
    erased += result.rowCount ?? 0;
    await client.query('reset role');
    await client.query(`select set_config('app.workspace_id', '', true)`);
    await client.query('set local row_security = off');
  }
  return erased;
}

/**
 * Columns that record how far a walk got, not a decision. They describe
 * pages and runs the nightly dump does not hold, so the overlay never writes
 * them: the database keeps its own, and a row the archive adds gets defaults.
 */
export const PROGRESS_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  // Matcher maintenance state belongs to the restored keys, not to the newer
  // decision archive (employer counts, pending recount, unkeyable diagnostics).
  workspace_settings: ['matching'],
  // Verification describes the archived grant/configuration, including a
  // cleared or failed check. Ingestion progress describes the nightly data.
  connections: ['backfill_cursor', 'cursor_run_id', 'last_event_at', 'last_success_at'],
  // Sink receipts and deliveries come from the nightly dump. A later scan
  // boundary can hide an owed erasure, and a run's cursor belongs to its dates.
  // The swept watermark vouches for the nightly's receipts, not the hourly's.
  sinks: [
    'backfill_cursor',
    'backfill_started_at',
    'backfill_completed_at',
    'receipts_pruned_through',
    'swept_through_seq',
    'swept_topics',
    'activity_expiry_position',
    'activity_refresh_from',
  ],
};
const DECISIONS = new Set<string>(DECISION_TABLES);

const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;
const stage = (table: string) => ident(`ocmgr_restore_${table}`);

type StagedTables = Map<string, { columns: string[]; rows: number }>;

/** An hourly connection must retain the provider tenant and grant cutoff proved alongside it. */
async function checkInstanceAppClaims(client: pg.Client, staged: StagedTables, source: DumpSource) {
  const table = 'instance_app_installations';
  if (staged.has(table)) {
    // A nightly claim retained only on the target must never receive hourly
    // deliveries. This also catches a conflicting unique key skipped by INSERT.
    const { rowCount } = await client.query(
      `select 1 from public.instance_app_installations t
        where t.released_at is null and not exists (
          select 1 from ${stage(table)} s where s.id = t.id and s.workspace_id = t.workspace_id
            and s.connection_id = t.connection_id and s.kind = t.kind and s.tenant_id = t.tenant_id
            and s.released_at is null) limit 1`,
    );
    if (!rowCount) return;
  } else {
    if (!staged.has('connections')) return;
    const sourceRows = source.manifest?.rows[table];
    const hasTable = (await liveColumns(client, table)).has('released_at');
    const target = hasTable
      ? (
          await client.query<{ total: number; live: number }>(
            `select count(*)::int as total, count(*) filter (where released_at is null)::int as live
             from public.instance_app_installations`,
          )
        ).rows[0]
      : { total: 0, live: 0 };
    // A database without this table has no claims. Claims are retained forever
    // and a released row never reopens. Equal totals in the dump's snapshot
    // prove no new claims if the nightly held only releases.
    if (
      target?.live === 0 &&
      (sourceRows === undefined
        ? target.total === 0
        : source.manifest?.snapshot && target.total === sourceRows)
    )
      return;
  }
  throw new CliError(
    'CONFIG',
    'The hourly archive cannot establish the restored instance app installation owners and grant checks.',
    'Recover the full backup alone, or use its following hourly archive containing instance_app_installations.',
  );
}

/** A previously accepted provider event must remain consumed, even after ownership moves. */
async function checkLifecycleReceipts(client: pg.Client, staged: StagedTables, source: DumpSource) {
  const table = 'instance_app_lifecycle_receipts';
  const receipts = staged.get(table);
  if (receipts) {
    // An hourly receipt can belong to a workspace created after the nightly.
    // Applying the rest of that archive would lose the global deduplication key.
    const { rowCount } = await client.query(
      `select 1 from ${stage(table)} s where not exists (
        select 1 from public.instance_app_lifecycle_receipts t
         where t.id = s.id and t.workspace_id = s.workspace_id) limit 1`,
    );
    const expectedRows = source.manifest?.snapshot ? source.manifest.rows[table] : undefined;
    if (!rowCount && (expectedRows === undefined || receipts.rows === expectedRows)) return;
  } else {
    const claims = 'instance_app_installations';
    if (!staged.has('connections') && !staged.has(claims)) return;
    const manifest = source.manifest;
    if (manifest?.snapshot && manifest.rows[table] !== undefined) {
      // These rows are append-only and the target must be the preceding nightly.
      const target = (await liveColumns(client, table)).has('id')
        ? (
            await client.query<{ n: number }>(
              'select count(*)::int as n from public.instance_app_lifecycle_receipts',
            )
          ).rows[0]?.n
        : 0;
      if (target === manifest.rows[table]) return;
    } else if (staged.has(claims)) {
      // Claims are never removed, including the one a provider revoked.
      const { rowCount } = await client.query(
        `select 1 from ${stage(claims)} where kind in ('github', 'slack') limit 1`,
      );
      if (!rowCount) return;
    } else if (
      manifest &&
      (manifest.rows[claims] === undefined || (manifest.snapshot && manifest.rows[claims] === 0))
    ) {
      return;
    }
  }
  throw new CliError(
    'CONFIG',
    'The hourly archive cannot establish the full set of provider lifecycle receipts.',
    'Recover a full backup or PITR point containing those receipts and their workspaces, or use a following hourly archive containing instance_app_lifecycle_receipts.',
  );
}

/** An offline connection upsert can resume a source with parked nightly receipts. */
async function releaseRestoredInbound(client: pg.Client, staged: StagedTables) {
  if (!staged.get('connections')?.columns.includes('status')) return;
  if (!(await liveColumns(client, 'inbound_events')).has('next_attempt_at')) return;
  await client.query(
    `update public.inbound_events e set error = null, next_attempt_at = null
       from public.connections c join ${stage('connections')} s
         on s.workspace_id = c.workspace_id and s.id = c.id
      where s.status = c.status and c.status::text <> all($2::text[])
        and e.workspace_id = c.workspace_id and e.connection_id = c.id
        and e.status = 'received' and e.dispatched_at is null and e.error = $1`,
    [STOPPED_DELIVERY, STOPPED_STATUSES],
  );
}

/** Inspect the old connection before the upsert. Only a new or changed runnable
 * provider can release a workspace's automatic requests parked for a resume. */
async function releaseRestoredEnrichment(client: pg.Client, staged: StagedTables) {
  const columns = staged.get('connections')?.columns;
  if (!columns?.includes('status') || !columns.includes('config')) return;
  if (!(await liveColumns(client, 'enrichment_requests')).has('next_attempt_at')) return;
  const changed = ['status', 'config', 'credentials_enc']
    .filter((c) => columns.includes(c))
    .map((c) => `t.${ident(c)} is distinct from s.${ident(c)}`)
    .join(' or ');
  await client.query(
    `update public.enrichment_requests e set next_attempt_at = now(), last_status = 'busy'
       where e.pending and not e.manual and e.next_attempt_at = $1::timestamptz
         and exists (select 1 from ${stage('connections')} s left join public.connections t
              on t.workspace_id = s.workspace_id and t.id = s.id
            where s.workspace_id = e.workspace_id and s.kind::text = 'enrichment'
              and s.config->>'connector' = 'enrichment' and s.status::text <> all($2::text[])
              and (${changed}))`,
    [HELD_UNTIL_ACTIVE.toISOString(), STOPPED_STATUSES],
  );
}

/** The worker settles stale cards after restart. Settling them during the
 * overlay would emit new events and incorrectly fence the second application. */
async function restoreRoutingHolds(client: pg.Client, staged: StagedTables): Promise<string[]> {
  if (!staged.get('connections')?.columns.includes('status')) return [];
  if (!(await liveColumns(client, 'deliveries')).has('error')) return [];
  const columns = await liveColumns(client, 'connections');
  const rules = `public.routing_rules r join public.connections c
      on c.workspace_id = r.workspace_id and c.id = r.destination_connection_id
      join ${stage('connections')} s on s.workspace_id = c.workspace_id and s.id = c.id and s.status = c.status
    where d.workspace_id = r.workspace_id and d.rule_id = r.id and d.status = 'pending'
      and d.error = $1 and c.kind = 'slack' and c.status::text <> all($2::text[])`;
  const params = [ROUTING_RECONNECT_ERROR, STOPPED_STATUSES];
  await client.query(
    `update public.deliveries d set error = $3, updated_at = now() from ${rules}
      and r.enabled and r.deleted_at is null
      ${columns.has('scope_lost_at') ? "and c.scope_lost_at->>'chatWrite' is null" : ''}
      ${columns.has('last_verify_detail') ? "and (c.last_verify_detail->'details'->'chatWrite') is distinct from 'false'::jsonb" : ''}`,
    [...params, ROUTING_RELEASED],
  );
  // Disabled/archived rules may be the last in their workspace: the normal
  // sweep discovers only live rules. Verification settles these using the
  // engine's usual eligibility, staleness and erasure checks after recovery.
  const { rows } = await client.query<{ workspace_id: string; id: string }>(
    `select distinct c.workspace_id, c.id from public.deliveries d, ${rules}
      order by c.workspace_id, c.id`,
    params,
  );
  return rows.map((c) => `ocmgr connection verify ${c.id} --workspace ${c.workspace_id} --json`);
}

/** A master-key rewrap keeps the workspace DEK and its authenticated canary. */
async function changedWorkspaceKeys(client: pg.Client, staged: StagedTables): Promise<string[]> {
  if (!staged.get('workspace_keys')?.columns.includes('wrapped_dek')) return [];
  const canary = staged.get('vault_canary')?.columns.includes('ciphertext')
    ? `and not exists (select 1 from public.vault_canary c join ${stage('vault_canary')} a
                        on a.workspace_id = c.workspace_id and a.ciphertext = c.ciphertext
                       where c.workspace_id = s.workspace_id)`
    : '';
  const { rows } = await client.query<{ workspace_id: string }>(
    `select s.workspace_id from ${stage('workspace_keys')} s
       left join public.workspace_keys t on t.workspace_id = s.workspace_id
      where s.wrapped_dek is distinct from t.wrapped_dek ${canary}`,
  );
  return rows.map((row) => row.workspace_id);
}

/** Check the actual rows after all upserts and before commit, including rows skipped by the overlay. */
async function checkRetainedCiphertext(client: pg.Client, staged: StagedTables, changed: string[]) {
  if (!changed.length) return;
  for (const { table, column, rowId } of schema.SECRET_COLUMNS) {
    if (!(await liveColumns(client, table)).has(column)) continue; // Older restored schema.
    const fromArchive = staged.get(table)?.columns.includes(column)
      ? `and not exists (select 1 from ${stage(table)} s
                          where s.workspace_id = t.workspace_id and s.${ident(rowId)} = t.${ident(rowId)}
                            and s.${ident(column)} = t.${ident(column)})`
      : '';
    const { rowCount } = await client.query(
      `select 1 from public.${ident(table)} t where t.workspace_id = any($1::uuid[])
          and t.${ident(column)} is not null ${fromArchive} limit 1`,
      [changed],
    );
    if (rowCount)
      throw new CliError(
        'CONFIG',
        `The hourly archive changes a workspace encryption key while ${table} retains ciphertext from the target.`,
        'Use a full backup taken after the workspace key rotation and an hourly archive following that backup, or recover the nightly backup alone.',
      );
  }
}

/**
 * One field of `COPY … TO STDOUT` text format, back to its value: `\N` is
 * NULL, and a backslash escapes the delimiter, the line breaks and itself.
 */
export function decodeCopyField(field: string): string | null {
  if (field === '\\N') return null;
  if (!field.includes('\\')) return field;
  let out = '';
  for (let i = 0; i < field.length; i++) {
    const c = field[i] as string;
    if (c !== '\\' || i === field.length - 1) {
      out += c;
      continue;
    }
    const next = field[++i] as string;
    switch (next) {
      case 'b':
        out += '\b';
        break;
      case 'f':
        out += '\f';
        break;
      case 'n':
        out += '\n';
        break;
      case 'r':
        out += '\r';
        break;
      case 't':
        out += '\t';
        break;
      case 'v':
        out += '\v';
        break;
      case 'x': {
        const hex = /^[0-9a-fA-F]{1,2}/.exec(field.slice(i + 1))?.[0];
        if (hex === undefined) out += 'x';
        else {
          out += String.fromCharCode(Number.parseInt(hex, 16));
          i += hex.length;
        }
        break;
      }
      default: {
        const octal = /^[0-7]{1,3}/.exec(field.slice(i))?.[0];
        if (octal === undefined) out += next;
        else {
          out += String.fromCharCode(Number.parseInt(octal, 8));
          i += octal.length - 1;
        }
      }
    }
  }
  return out;
}

/** `COPY public.links (id, "key", …) FROM stdin;` → the table and its columns. */
export function parseCopyHeader(line: string): { table: string; columns: string[] } | null {
  const match = /^COPY public\.("(?:[^"]|"")+"|[a-z_][a-z0-9_]*) \((.*)\) FROM stdin;$/.exec(line);
  if (match === null) return null;
  const unquote = (name: string) =>
    name.startsWith('"') ? name.slice(1, -1).replaceAll('""', '"') : name;
  return {
    table: unquote(match[1] as string),
    columns: (match[2] as string).split(', ').map(unquote),
  };
}

/** `age -d | pg_restore --data-only -f -`: the archive as a SQL script on stdout. */
function archiveScript(
  source: DumpSource,
  identity: string | null,
  url: string,
  pgRestore: string,
) {
  // No connection is made: with --file, pg_restore writes the script instead.
  // The connection's environment is passed anyway for its PG* settings.
  const connection = pgDumpConnection(url);
  const restore = spawn(
    pgRestore,
    ['--data-only', '--file=-', ...(identity === null ? [source.path] : [])],
    {
      env: { ...process.env, ...connection.env },
      stdio: [identity === null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    },
  );
  let stderr = '';
  restore.stderr?.setEncoding('utf8');
  restore.stderr?.on('data', (chunk: string) => {
    stderr += chunk;
  });
  const done = new Promise<void>((resolve, reject) => {
    restore.on('error', reject);
    restore.on('close', (code) => {
      if (code === 0) return resolve();
      reject(
        new CliError(
          'CONFIG',
          // pg_restore's own last line is the cause ("unsupported version
          // (1.16) in file header" is a client older than the archive), so it
          // is the message, not a footnote to an exit code.
          stderr.trim() === ''
            ? `pg_restore could not read ${source.origin} (exit ${code ?? 1})`
            : `pg_restore could not read ${source.origin}: ${stderr.trim().split('\n').at(-1)}`,
          /unsupported version/.test(stderr)
            ? 'The archive was written by a newer pg_dump than this pg_restore. Install the PostgreSQL client tools matching the server (`apt-get install postgresql-client-17`, `brew install postgresql@17`), or run the command inside the app image, which ships them.'
            : stderr.trim() === ''
              ? 'Check that this is an `ocmgr-decisions-…` archive and not a manifest or a partial download.'
              : stderr.trim().split('\n').slice(-3).join(' '),
        ),
      );
    });
  });
  restore.stdin?.on('error', () => {});
  let age: ReturnType<typeof spawn> | undefined;
  let decrypted: Promise<void> = Promise.resolve();
  if (identity !== null) {
    age = spawn('age', ['--decrypt', '--identity', '-', source.path], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let ageErr = '';
    age.stderr?.setEncoding('utf8');
    age.stderr?.on('data', (chunk: string) => {
      ageErr += chunk;
    });
    decrypted = new Promise<void>((resolve, reject) => {
      age?.on('error', reject);
      age?.on('close', (code) => {
        if (code === 0) return resolve();
        reject(
          new CliError(
            'CONFIG',
            'age could not decrypt this archive',
            ageErr.trim().split('\n').slice(-2).join(' '),
          ),
        );
      });
    });
    age.stdin?.on('error', () => {});
    age.stdin?.end(identity);
    age.stdout?.pipe(restore.stdin as NodeJS.WritableStream);
  }
  const finished = Promise.all([done, decrypted]).then(() => undefined);
  // Awaited on success; on any earlier failure the processes are killed and
  // their exit is not news, so it must not become an unhandled rejection.
  finished.catch(() => undefined);
  return {
    stdout: restore.stdout as NodeJS.ReadableStream,
    finished,
    kill() {
      restore.kill('SIGTERM');
      age?.kill('SIGTERM');
    },
  };
}

/** Where a PostgreSQL client may live besides PATH, by major. */
function clientDirs(major: number): string[] {
  return [
    `/usr/lib/postgresql/${major}/bin`,
    `/opt/homebrew/opt/postgresql@${major}/bin`,
    `/usr/local/opt/postgresql@${major}/bin`,
  ];
}

/**
 * A pg_restore at least as new as the pg_dump that wrote the archive (the
 * server's major, and the archive manifest's).
 *
 * An older one cannot read the file at all ("unsupported version (1.16) in
 * file header"). This is not a corner case: Ubuntu's `pg_wrapper` runs the
 * default cluster's client when no server is named, and the overlay names
 * none (`--file=-`), so a runner or host with postgresql-client-16 and -17
 * both installed can get 16 from PATH while a connected restore gets 17.
 * So: PATH if it is new enough, otherwise the newest installed client that is,
 * otherwise a CONFIG error naming both versions and the fix.
 * The app image ships postgresql-client-17 (Dockerfile), which is why the
 * documented flow runs the command inside it.
 */
export async function pgRestoreFor(needed: number): Promise<string> {
  const onPath = majorVersion(await toolVersion('pg_restore'));
  if (onPath !== null && onPath >= needed) return 'pg_restore';
  for (let major = Math.max(needed, 20); major >= needed; major--)
    for (const dir of clientDirs(major)) {
      const candidate = join(dir, 'pg_restore');
      if (!existsSync(candidate)) continue;
      const found = majorVersion(await toolVersion(candidate));
      if (found !== null && found >= needed) return candidate;
    }
  throw new CliError(
    'CONFIG',
    onPath === null
      ? 'pg_restore is not on PATH'
      : `pg_restore is ${onPath} and the archive was written by PostgreSQL ${needed}`,
    `pg_restore cannot read an archive from a newer pg_dump. Install postgresql-client-${needed} (apt, from apt.postgresql.org) or \`brew install postgresql@${needed}\`, or run this inside the app image, which ships postgresql-client-17: \`docker compose run --rm app ocmgr restore … --decisions\`.`,
  );
}

interface Column {
  name: string;
  type: string;
}

async function liveColumns(client: pg.ClientBase, table: string): Promise<Map<string, Column>> {
  const { rows } = await client.query<{ name: string; type: string }>(
    `select a.attname as name, format_type(a.atttypid, a.atttypmod) as type
       from pg_attribute a
      where a.attrelid = to_regclass($1) and a.attnum > 0 and not a.attisdropped`,
    [`public.${ident(table)}`],
  );
  return new Map(rows.map((r) => [r.name, r]));
}

async function primaryKey(client: pg.ClientBase, table: string): Promise<string[]> {
  const { rows } = await client.query<{ name: string }>(
    `select a.attname as name
       from pg_index i
       join lateral unnest(i.indkey) with ordinality k(attnum, n) on true
       join pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.attnum
      where i.indrelid = to_regclass($1) and i.indisprimary
      order by k.n`,
    [`public.${ident(table)}`],
  );
  return rows.map((r) => r.name);
}

interface ForeignKey {
  columns: string[];
  parent: string;
  parentColumns: string[];
}

async function foreignKeys(client: pg.ClientBase, table: string): Promise<ForeignKey[]> {
  const { rows } = await client.query<{
    columns: string[];
    parent: string;
    parent_schema: string;
    parent_columns: string[];
  }>(
    `select array(select a.attname from unnest(c.conkey) with ordinality k(attnum, n)
                    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum
                   order by k.n)::text[] as columns,
            p.relname as parent, pn.nspname as parent_schema,
            array(select a.attname from unnest(c.confkey) with ordinality k(attnum, n)
                    join pg_attribute a on a.attrelid = c.confrelid and a.attnum = k.attnum
                   order by k.n)::text[] as parent_columns
       from pg_constraint c
       join pg_class p on p.oid = c.confrelid
       join pg_namespace pn on pn.oid = p.relnamespace
      where c.contype = 'f' and c.conrelid = to_regclass($1)`,
    [`public.${ident(table)}`],
  );
  return rows
    .filter((r) => r.parent_schema === 'public')
    .map((r) => ({ columns: r.columns, parent: r.parent, parentColumns: r.parent_columns }));
}

/**
 * Parents before children among the staged tables, so a child's references are
 * checked against rows this run has already put back. Ties keep
 * {@link DECISION_TABLES}' order, except {@link FIRST}: keys and canaries go
 * before the ciphertext that needs them, and a negative assertion revoked in
 * the archive is revoked before a link it would otherwise refuse is inserted.
 */
export function overlayOrder(tables: readonly string[], parents: Map<string, string[]>): string[] {
  const rank = (t: string) => {
    const first = FIRST.indexOf(t);
    return first >= 0 ? first - FIRST.length : DECISION_TABLES.indexOf(t as never);
  };
  const pending = [...tables].sort((a, b) => rank(a) - rank(b));
  const done: string[] = [];
  while (pending.length > 0) {
    const index = pending.findIndex((t) =>
      (parents.get(t) ?? []).every((p) => p === t || !pending.includes(p)),
    );
    // A cycle between two decision tables: keep the preferred order for it.
    const [next] = pending.splice(index < 0 ? 0 : index, 1);
    done.push(next as string);
  }
  return done;
}

/**
 * Rows of a decision table that record what already happened to a member, not
 * a decision about them. A merge leaves them on the member they describe, so
 * the overlay does too: moved to the survivor, somebody who left a segment by
 * being merged reads as a person merged into themselves.
 */
const HISTORY_ROWS: Readonly<Record<string, string>> = {
  segment_memberships: 's.left_at is not null',
};

/** Columns that say where a row was before a merge: the member that was merged away. */
const HISTORY_COLUMNS: Readonly<Record<string, string>> = { label_duplicates: 'from_member_id' };

/**
 * Drop an archived open membership whose place this database's own row holds.
 *
 * The member rebuild after an earlier run can choose another survivor than the
 * archive did. It then ends the archive's row and opens one the archive has
 * never seen, for the same segment and person, and only one may be open.
 */
async function yieldOpenMemberships(client: pg.Client, staged: string): Promise<void> {
  await client.query(
    `delete from ${staged} s using public.segment_memberships t
      where s.left_at is null and t.left_at is null and t.id <> s.id
        and t.workspace_id = s.workspace_id and t.segment_id = s.segment_id
        and t.member_id = s.member_id
        and not exists (select 1 from ${staged} a where a.id = t.id)`,
  );
}

/** The labels a member has once, and the column that says which one. */
const LABEL_KEYS: Readonly<Record<string, string>> = {
  member_tags: 'tag_id',
  segment_members: 'segment_id',
  member_custom_values: 'field_id',
};

/**
 * A row about a member that this database merged away goes on the survivor,
 * and still says whose it is. The archive did not merge that member, so its row
 * does not say so: this database's own row does after an earlier run, and the
 * member that was merged away does before one.
 */
async function keepOrigins(client: pg.Client, table: string, staged: string): Promise<void> {
  const key = LABEL_KEYS[table];
  const waits = table === 'label_duplicates';
  if (key === undefined && !waits && table !== 'notes') return;
  if (!(await liveColumns(client, table)).has('origin_identity_id')) return;
  const same =
    key === undefined
      ? 't.id = s.id'
      : `t.member_id = m.target and t.${ident(key)} = s.${ident(key)} and t.origin_member_id = m.id`;
  await client.query(
    `update ${staged} s set
        origin_identity_id = coalesce(s.origin_identity_id,
          (select t.origin_identity_id from public.${ident(table)} t where ${same} limit 1),
          (select anchor_identity_id from public.members where id = m.id)),
        ${
          waits
            ? `label = s.label || jsonb_build_object('origin_member_id',
                coalesce(s.label ->> 'origin_member_id', m.id::text))`
            : 'origin_member_id = coalesce(s.origin_member_id, m.id)'
        }
      from ${MEMBER_MAP} m where m.id = s.member_id`,
  );
}

/**
 * Take off the nightly's copy of a label that the archive has in another place,
 * because a merge moved it after the nightly. The member rebuild makes that
 * merge again, and would put the copy behind the row that the archive brings.
 * A row is the same one when the same member got it at the same time. A value
 * that somebody replaced on the merged member kept only the time, and one that
 * an import wrote for another person can have that time too: that one is still
 * in its place in the archive. A label that waited and shows now, on the same
 * member, has moved as well.
 */
async function dropMovedLabels(
  client: pg.Client,
  table: string,
  stagedTables: StagedTables,
): Promise<void> {
  if (!(await liveColumns(client, 'label_duplicates')).has('label')) return;
  const moved = (name: string, key: string, t: string) => {
    const places: string[] = [];
    if (stagedTables.has(name))
      places.push(`select coalesce(m.target, s.member_id) as member_id, s.${ident(key)} as key,
          coalesce(s.origin_member_id, s.member_id) as written_on, s.created_at,
          s.origin_member_id is null as own
        from ${stage(name)} s left join ${MEMBER_MAP} m on m.id = s.member_id`);
    if (stagedTables.has('label_duplicates'))
      places.push(`select coalesce(m.target, d.member_id), d.${ident(key)},
          coalesce((d.label ->> 'origin_member_id')::uuid, d.from_member_id),
          (d.label ->> 'created_at')::timestamptz, false
        from ${stage('label_duplicates')} d left join ${MEMBER_MAP} m on m.id = d.member_id
        where d.${ident(key)} is not null`);
    if (places.length === 0) return 'false';
    const archived = places.join(' union all ');
    return `exists (select 1 from (${archived}) a
        join public.members at on at.id = a.member_id
       where a.key = ${t}.key and a.created_at = ${t}.created_at
         ${
           // A new merge gives a waiting label another id.
           table === 'label_duplicates' ? '' : `and a.member_id <> ${t}.member_id`
}
         and not exists (select 1 from ${ERASED_MEMBERS} e where e.id = a.member_id)
         and (a.written_on = ${t}.written_on${
           name === 'member_custom_values'
             ? ` or (a.own and a.member_id <> ${t}.member_id
                  and not exists (select 1 from public.member_custom_values o
                    where o.member_id = a.member_id and o.field_id = a.key
                      and o.created_at = a.created_at)
                  and not exists (select 1 from (${archived}) still
                    where still.member_id = ${t}.member_id and still.key = a.key
                      and still.created_at = a.created_at))`
             : ''
}))`;
  };
  const key = LABEL_KEYS[table];
  if (key !== undefined) {
    await client.query(
      `delete from public.${ident(table)} l using (
          select member_id, ${ident(key)} as key, coalesce(origin_member_id, member_id) as written_on,
            created_at from public.${ident(table)}) t
        where l.member_id = t.member_id and l.${ident(key)} = t.key and ${moved(table, key, 't')}`,
    );
  } else if (table === 'label_duplicates') {
    for (const [name, column] of Object.entries(LABEL_KEYS))
      await client.query(
        `delete from public.label_duplicates l using (
            select id, member_id, ${ident(column)} as key,
              coalesce((label ->> 'origin_member_id')::uuid, from_member_id) as written_on,
              (label ->> 'created_at')::timestamptz as created_at
            from public.label_duplicates where ${ident(column)} is not null) t
          where l.id = t.id and ${moved(name, column, 't')}
            and not exists (select 1 from ${stage('label_duplicates')} s where s.id = l.id)`,
      );
  }
}

/**
 * Write an archived label where the member rebuild after an earlier run put it.
 *
 * When that rebuild chose another survivor, the archive's row for the member
 * it merged away waits behind the survivor's own (`label_duplicates`). It must
 * not go over the survivor's row, which is about another person.
 */
async function settleWaitingLabels(
  client: pg.Client,
  table: string,
  staged: string,
  columns: readonly string[],
): Promise<number> {
  // A database from before there was such a table, in a dry run.
  if (!(await liveColumns(client, 'label_duplicates')).has('label')) return 0;
  const key = LABEL_KEYS[table];
  if (key === undefined) {
    if (table === 'label_duplicates')
      // The merge gave it a new place in the order as well.
      await client.query(
        `update ${staged} s set rank = t.rank from public.label_duplicates t, ${MEMBER_MAP} m
          where t.id = s.id and m.id = s.member_id`,
      );
    return 0;
  }
  const live = [...(await liveColumns(client, table)).keys()];
  const placed = `m.id = s.member_id and d.member_id = m.target and d.from_member_id = s.member_id
      and d.${ident(key)} = s.${ident(key)}
      and not exists (select 1 from ${ERASED_MEMBERS} e where e.id in (m.id, m.target))`;
  const kept = [
    'member_id',
    'origin_identity_id',
    'origin_member_id',
    ...live.filter((c) => !columns.includes(c)),
  ];
  const updated = await client.query(
    `update public.label_duplicates d set label = d.label || (to_jsonb(s) - $1::text[])
       from ${staged} s, ${MEMBER_MAP} m
      where ${placed}
        and to_jsonb(jsonb_populate_record(null::public.${ident(table)}, d.label)) - $1::text[]
          is distinct from to_jsonb(s) - $1::text[]`,
    [kept],
  );
  await client.query(
    `delete from ${staged} s using public.label_duplicates d, ${MEMBER_MAP} m where ${placed}`,
  );
  return updated.rowCount ?? 0;
}

/** What `rebuildMemberCache` records; see {@link refuseNewerThanArchive}. */
export const MEMBER_REBUILD_ACTIONS = [
  'cache.rebuilt',
  'member.labels_adopted',
  'member.labels_not_carried',
] as const;
const ERASED_MEMBERS = 'ocmgr_restore_erased_members';
const MEMBER_MAP = 'ocmgr_restore_member_map';

/**
 * Every merged member in an archived workspace, and the terminal member
 * at the end of its `merged_into` chain. An archive taken before a rebuild
 * picked a different survivor names the member the rebuild tombstoned; without
 * this, a second run would move notes and labels back onto that tombstone,
 * where nothing reads them.
 */
async function stageMemberMap(client: pg.ClientBase, workspaces: string[]): Promise<void> {
  await client.query(
    `create temporary table ${MEMBER_MAP} on commit drop as
     with recursive chain(workspace_id, id, target) as (
       select workspace_id, id, id from public.members
        where merged_into is null and workspace_id = any($1::uuid[])
       union all
       select m.workspace_id, m.id, c.target
         from chain c join public.members m
           on m.workspace_id = c.workspace_id and m.merged_into = c.id
     )
     select id, target from chain where id <> target`,
    [workspaces],
  );
  await client.query(`create index on ${MEMBER_MAP} (id)`);
  // Walk backwards from terminal members: convergent histories are visited
  // once, with no arbitrary depth cap or per-origin path expansion. A cycle
  // cannot reach a terminal member, so it stays out of the map. Erased rows
  // are already excluded separately, including their historical references.
  const unresolved = await client.query(
    `select 1 from public.members m
      where m.workspace_id = any($1::uuid[]) and m.merged_into is not null
        and not exists (select 1 from ${MEMBER_MAP} r where r.id = m.id)
        and not exists (select 1 from ${ERASED_MEMBERS} e where e.id = m.id)
      limit 1`,
    [workspaces],
  );
  if (unresolved.rows.length > 0)
    throw new CliError(
      'CONFIG',
      'a member merge history in an archived workspace has no terminal member',
      'The restored database contains a cyclic or broken merge history. Nothing was written. Restore a consistent nightly dump before applying the decisions archive.',
    );
}
const ERASED_IDENTITIES = 'ocmgr_restore_erased_identities';

/**
 * The precondition (step 2 of the header), with no override: this database
 * holds nothing that happened after the archive was taken. Every decision
 * records an audit row and every label change an outbound event, in the
 * workspace it belongs to, and migrations write neither.
 *
 * The audit rows {@link MEMBER_REBUILD_ACTIONS} names are not decisions:
 * they are what `rebuildMemberCache`, the derivation of members from links
 * that this overlay itself runs after it commits, writes. Counting them would
 * refuse the re-run that finishes a rebuild which failed partway; on a
 * live database a merge that moves labels also writes a `member.merged` or a
 * link row, which is counted.
 */
async function refuseNewerThanArchive(
  client: pg.ClientBase,
  source: DumpSource,
  workspaces: string[],
): Promise<void> {
  const startedAt = source.manifest?.startedAt;
  if (startedAt === undefined || startedAt === null || Number.isNaN(Date.parse(startedAt))) {
    throw new CliError(
      'CONFIG',
      `${source.origin} has no manifest saying when it was taken`,
      'An hourly archive is applied only to a database entirely older than it, and only its `.manifest.json` says when it was taken. Keep the manifest beside the archive (`ocmgr backup --decisions` writes one) and try again.',
    );
  }
  if (workspaces.length === 0) return;
  const { rows } = await client.query<{
    source: string;
    what: string;
    workspace_id: string;
    at: Date;
  }>(
    `select * from (
       (select 'audit_events' as source, action as what, workspace_id, created_at as at
          from public.audit_events where workspace_id = any($1::uuid[])
           and action <> all($3::text[])
         order by created_at desc limit 1)
       union all
       (select 'outbound_events', topic, workspace_id, created_at
          from public.outbound_events where workspace_id = any($1::uuid[])
         order by created_at desc limit 1)
     ) newest
     where at > $2::timestamptz
     order by at desc limit 1`,
    [workspaces, startedAt, [...MEMBER_REBUILD_ACTIONS]],
  );
  const newest = rows[0];
  if (newest === undefined) return;
  throw new CliError(
    'CONFLICT',
    `this database holds activity from ${newest.at.toISOString()} (${newest.source}: ${newest.what}, workspace ${newest.workspace_id}), after the archive was taken at ${startedAt}`,
    'An hourly archive is applied only to a database entirely older than it: the nightly dump it follows, freshly restored into an empty database with the app stopped. Restore that nightly with `ocmgr restore <nightly> --into <new database>` and apply the archive to the new database. There is no override.',
  );
}

/**
 * Every identity and member this database's erasure audit rows name, and every
 * member merged into one of them (step 4 of the header), staged for the
 * filter. Read from the database, not the archive: it is what the database
 * erased that must not come back.
 */
async function stageErased(client: pg.ClientBase): Promise<void> {
  const uuid = `'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'`;
  await client.query(
    `create temporary table ${ERASED_IDENTITIES} on commit drop as
     select distinct id::uuid as id from (
       select jsonb_array_elements_text(case when jsonb_typeof(subjects->'identityIds') = 'array'
                then subjects->'identityIds' else '[]' end) as id
         from public.audit_events where action = 'member.redacted'
       union all
       select jsonb_array_elements_text(case when jsonb_typeof(subjects->'twinIdentityIds') = 'array'
                then subjects->'twinIdentityIds' else '[]' end)
         from public.audit_events where action = 'member.redacted'
     ) named where id ~* ${uuid}`,
  );
  await client.query(
    `create temporary table ${ERASED_MEMBERS} on commit drop as
     with recursive erased(id) as (
       select (subjects->>'memberId')::uuid from public.audit_events
        where action = 'member.redacted' and subjects->>'memberId' ~* ${uuid}
       union
       select m.id from public.members m join erased e on m.merged_into = e.id
     )
     select distinct id from erased`,
  );
  await client.query(`create index on ${ERASED_IDENTITIES} (id)`);
  await client.query(`create index on ${ERASED_MEMBERS} (id)`);
}

/**
 * The nightly can be from before this release. The member rebuild and the
 * columns of the archive are this release's, so the schema has to be too.
 */
async function migrateFirst(targetUrl: string): Promise<void> {
  const pool = databasePool({
    connectionString: targetUrl,
    max: 1,
    connectionTimeoutMillis: 10_000,
  });
  pool.on('error', () => {});
  try {
    const { rows } = await pool.query<{ at: string | null }>(
      `select to_regclass('drizzle.__drizzle_migrations')::text as at`,
    );
    // Not a restored Datum database: the overlay says what is wrong with it.
    if (rows[0]?.at) await runMigrations(pool);
  } catch (error) {
    if ((error as { code?: string }).code === undefined) throw error;
    throw new CliError(
      'DATABASE',
      'could not bring the restored database to this release before applying the archive',
      error instanceof Error ? error.message : String(error),
    );
  } finally {
    await pool.end().catch(() => undefined);
  }
}

/**
 * Stage the archive and apply it. The caller owns the archive file and its
 * cleanup; this owns the database connection.
 */
export async function overlayDecisions(
  targetUrl: string,
  source: DumpSource,
  identity: string | null,
  options: {
    dryRun?: boolean;
    /** The rebuild, injectable so a test can make it fail once. */
    rebuildMemberCache?: typeof rebuildMemberCache;
  } = {},
): Promise<DecisionOverlayResult> {
  if (options.dryRun !== true) await migrateFirst(targetUrl);
  const client = databaseClient({ connectionString: targetUrl, connectionTimeoutMillis: 10_000 });
  // pg emits idle failures independently of query promises. The next query
  // rejects on the dead client; keep the event from terminating the process.
  client.on('error', () => {});
  await client.connect().catch(async (err: unknown) => {
    await client.end().catch(() => undefined);
    throw new CliError(
      'DATABASE',
      'could not reach the database to restore into',
      err instanceof Error ? err.message : String(err),
    );
  });
  let restoreTool: string;
  try {
    const { rows: version } = await client.query<{ v: string }>(
      `select current_setting('server_version') as v`,
    );
    const needed = Math.max(
      majorVersion(version[0]?.v ?? null) ?? 0,
      majorVersion(source.manifest?.serverVersion ?? null) ?? 0,
    );
    restoreTool = await pgRestoreFor(needed);
  } catch (error) {
    await client.end().catch(() => undefined);
    throw error;
  }
  let script: ReturnType<typeof archiveScript> | undefined;
  const staged: StagedTables = new Map();
  let committed = false;
  /** The table being applied, for a refusal to name. */
  let applying: string | undefined;
  try {
    await client.query('begin');
    // Every workspace's rows, as `pg_restore` itself reads and writes them.
    // A role subject to row-level security fails here, loudly, rather than
    // restoring only the rows one policy happened to admit.
    await client.query('set local row_security = off');

    let current: { table: string; columns: string[]; casts: string[]; batch: unknown[][] } | null =
      null;
    const flush = async () => {
      if (current === null || current.batch.length === 0) return;
      const { table, columns, casts, batch } = current;
      current.batch = [];
      await client.query(
        `insert into ${stage(table)} (${columns.map(ident).join(', ')})
         select ${casts.join(', ')} from jsonb_array_elements($1::jsonb) r`,
        [JSON.stringify(batch)],
      );
      const entry = staged.get(table);
      if (entry !== undefined) entry.rows += batch.length;
    };

    // Start the child only when its reader can attach immediately. A small
    // archive can finish during the awaited transaction setup; Node drains a
    // child's unread stdout on exit, losing both the rows and the end event.
    script = archiveScript(source, identity, targetUrl, restoreTool);
    const lines = createInterface({ input: script.stdout, crlfDelay: Number.POSITIVE_INFINITY });
    for await (const line of lines) {
      if (current !== null) {
        if (line === '\\.') {
          await flush();
          current = null;
          continue;
        }
        current.batch.push(line.split('\t').map(decodeCopyField));
        if (current.batch.length >= CHUNK) await flush();
        continue;
      }
      if (!line.startsWith('COPY ')) continue;
      const header = parseCopyHeader(line);
      if (header === null || !DECISIONS.has(header.table)) {
        throw new CliError(
          'USAGE',
          `${source.origin} holds ${header?.table ?? 'a table'} data, which is not one of the decision tables`,
          'This is a full dump, not an hourly `ocmgr-decisions-…` archive. Restore it with `ocmgr restore <dump> --into <url>` into an empty database instead.',
        );
      }
      const live = await liveColumns(client, header.table);
      const missing = header.columns.filter((c) => !live.has(c));
      if (missing.length > 0) {
        throw new CliError(
          'CONFIG',
          `${header.table} in the archive has ${missing.join(', ')}, which this database does not`,
          'The archive was taken at a later migration. Run `ocmgr migrate` against the database first.',
        );
      }
      // A database migrated past the archive has columns the archive never
      // carried. Staged rows take the column's default, and a column with no
      // default must not refuse them: the upsert below writes only the
      // archive's own columns, so the database keeps its value for the rest.
      await client.query(
        `create temporary table ${stage(header.table)} (like public.${ident(header.table)} including defaults) on commit drop`,
      );
      for (const column of live.keys())
        if (!header.columns.includes(column))
          await client.query(
            `alter table ${stage(header.table)} alter column ${ident(column)} drop not null`,
          );
      staged.set(header.table, { columns: header.columns, rows: 0 });
      current = {
        table: header.table,
        columns: header.columns,
        casts: header.columns.map((c, i) => `(r->>${i})::${(live.get(c) as Column).type}`),
        batch: [],
      };
    }
    if (current !== null) {
      throw new CliError(
        'CONFIG',
        `${source.origin} ends inside the data for ${current.table}`,
        'The archive is truncated. Use another hourly archive, or the nightly dump alone.',
      );
    }
    await script.finished;

    const parents = new Map<string, string[]>();
    const keys = new Map<string, ForeignKey[]>();
    for (const table of staged.keys()) {
      const fks = await foreignKeys(client, table);
      keys.set(table, fks);
      parents.set(
        table,
        fks.map((fk) => fk.parent).filter((p) => staged.has(p)),
      );
    }

    // The workspaces the archive holds decisions for, and so the ones whose
    // activity says whether this database is older than the archive.
    const archived = new Set<string>();
    for (const [table, { columns }] of staged)
      if (columns.includes('workspace_id'))
        for (const row of (
          await client.query<{ workspace_id: string }>(
            `select distinct workspace_id from ${stage(table)}`,
          )
        ).rows)
          archived.add(row.workspace_id);
    await refuseNewerThanArchive(client, source, [...archived]);
    await stageErased(client);
    await stageMemberMap(client, [...archived]);

    const changedKeys = await changedWorkspaceKeys(client, staged);
    await releaseRestoredEnrichment(client, staged);
    const tables: DecisionTableReport[] = [];
    const workspaces = new Set<string>();
    const followUps = (routing: string[]) => {
      const ids = [...workspaces].sort();
      return {
        workspaces: ids,
        next: [...ids.map((id) => `ocmgr profiles rebuild --workspace ${id} --json`), ...routing],
      };
    };
    const touched = new Set<string>();
    for (const table of overlayOrder([...staged.keys()], parents)) {
      applying = table;
      const { columns: archived, rows } = staged.get(table) as { columns: string[]; rows: number };
      const progress = PROGRESS_COLUMNS[table] ?? [];
      const columns = archived.filter((c) => !progress.includes(c));
      const pk = await primaryKey(client, table);
      if (pk.length === 0 || pk.some((c) => !columns.includes(c))) {
        throw new CliError(
          'INTERNAL',
          `${table} has no primary key the archive carries`,
          'Every decision table is keyed; report this with the table name.',
        );
      }
      const T = `public.${ident(table)}`;
      const S = stage(table);
      // A member this database has merged away is the member it was merged
      // into (step 3): an archive row about it applies to the survivor, and
      // two rows that become one are one.
      const settled = await settleWaitingLabels(client, table, S, columns);
      await keepOrigins(client, table, S);
      for (const column of (ERASURE_COLUMNS[table]?.members ?? []).filter(
        (c) => columns.includes(c) && c !== HISTORY_COLUMNS[table],
      )) {
        await client.query(
          `update ${S} s set ${ident(column)} = m.target
             from ${MEMBER_MAP} m
            where s.${ident(column)} = m.id and not (${HISTORY_ROWS[table] ?? 'false'})`,
        );
        if (pk.includes(column))
          await client.query(
            `delete from ${S} a using ${S} b
              where ${pk.map((c) => `a.${ident(c)} = b.${ident(c)}`).join(' and ')}
                and a.ctid > b.ctid`,
          );
      }
      if (table === 'segment_memberships') await yieldOpenMemberships(client, S);
      await dropMovedLabels(client, table, staged);
      const resolves = (keys.get(table) ?? []).map((fk) => {
        const anyNull = fk.columns.map((c) => `s.${ident(c)} is null`).join(' or ');
        const match = fk.columns
          .map((c, i) => `p.${ident(fk.parentColumns[i] as string)} = s.${ident(c)}`)
          .join(' and ');
        return `(${anyNull} or exists (select 1 from public.${ident(fk.parent)} p where ${match}))`;
      });
      // A label that came with an account the nightly never had would stay with
      // the member it was merged into for good.
      if (columns.includes('origin_identity_id'))
        resolves.push(`(s.origin_identity_id is null or exists
          (select 1 from public.identities i where i.id = s.origin_identity_id))`);
      const ok = resolves.length === 0 ? 'true' : resolves.join(' and ');
      const samePk = pk.map((c) => `t.${ident(c)} = s.${ident(c)}`).join(' and ');
      const list = columns.map(ident).join(', ');

      const skipped = await client.query<{ n: number }>(
        `select count(*)::int as n from ${S} s where not (${ok})`,
      );
      // Never about an erased person (step 4), whatever the archive says.
      const named = ERASURE_COLUMNS[table] ?? {};
      const erasedRef = [
        ...(named.members ?? [])
          .filter((c) => columns.includes(c))
          .map((c) => `coalesce(s.${ident(c)} in (select id from ${ERASED_MEMBERS}), false)`),
        ...(named.identities ?? [])
          .filter((c) => columns.includes(c))
          .map((c) => `coalesce(s.${ident(c)} in (select id from ${ERASED_IDENTITIES}), false)`),
      ];
      const aboutErased = erasedRef.length === 0 ? 'false' : erasedRef.join(' or ');
      const erased =
        (
          await client.query<{ n: number }>(
            `select count(*)::int as n from ${S} s where (${ok}) and (${aboutErased})`,
          )
        ).rows[0]?.n ?? 0;
      // A note revision changes in one way only, by erasure, and only the
      // redactor may make that change.
      const erasesRevision = 't.body is not null and s.body is null';
      // Updates first: a row the archive moved forward (a revoked key, a
      // removed link) must be in its archived state before anything inserted
      // after it is checked against it.
      const changed = columns
        .filter((c) => !pk.includes(c))
        .map((c) => `t.${ident(c)}::text is distinct from s.${ident(c)}::text`);
      const updated =
        changed.length === 0
          ? { rowCount: 0 }
          : table === 'note_revisions'
            ? { rowCount: await eraseRevisions(client, S, samePk, ok, erasesRevision) }
            : await client.query(
                `update ${T} t set ${columns
                  .filter((c) => !pk.includes(c))
                  .map((c) => `${ident(c)} = s.${ident(c)}`)
                  .join(', ')}
                 from ${S} s
                where ${samePk} and (${ok}) and (${changed.join(' or ')})
                  and not (${aboutErased})`,
              );
      const inserted = await client.query(
        `insert into ${T} (${list}) overriding system value
         select ${columns.map((c) => `s.${ident(c)}`).join(', ')} from ${S} s
          where (${ok}) and not (${aboutErased})
            and not exists (select 1 from ${T} t where ${samePk})
         on conflict do nothing`,
      );
      const notInArchive = await client.query<{ n: number }>(
        `select count(*)::int as n from ${T} t where not exists (select 1 from ${S} s where ${samePk})`,
      );
      const notInArchiveKeys = (
        await client.query<Record<string, unknown>>(
          `select ${pk.map((c) => `t.${ident(c)}`).join(', ')} from ${T} t
            where not exists (select 1 from ${S} s where ${samePk})
            order by ${pk.map((c) => `t.${ident(c)}`).join(', ')} limit ${NOT_IN_ARCHIVE_SHOWN}`,
        )
      ).rows;
      if (columns.includes('workspace_id'))
        for (const row of (
          await client.query<{ workspace_id: string }>(`select distinct workspace_id from ${S}`)
        ).rows)
          workspaces.add(row.workspace_id);
      const report: DecisionTableReport = {
        table,
        inArchive: rows,
        inserted: inserted.rowCount ?? 0,
        updated: (updated.rowCount ?? 0) + settled,
        unchanged: 0,
        skipped: skipped.rows[0]?.n ?? 0,
        notInArchive: notInArchive.rows[0]?.n ?? 0,
        notInArchiveKeys,
        erased,
      };
      report.unchanged =
        report.inArchive - report.inserted - report.updated - report.skipped - report.erased;
      tables.push(report);
      // Every workspace the archive has links for, whatever this run changed:
      // a run after a commit whose rebuild failed changes nothing, and must
      // still rebuild. Rebuilding is verify-then-apply, so a workspace whose
      // cache already agrees with its links is read and not written.
      if (table === 'links') {
        const { rows: workspaces } = await client.query<{ workspace_id: string }>(
          `select distinct workspace_id from ${S}`,
        );
        for (const w of workspaces) touched.add(w.workspace_id);
      }
    }

    await checkRetainedCiphertext(client, staged, changedKeys);
    await checkInstanceAppClaims(client, staged, source);
    await checkLifecycleReceipts(client, staged, source);
    await releaseRestoredInbound(client, staged);
    const routing = await restoreRoutingHolds(client, staged);
    if (options.dryRun === true) {
      await client.query('rollback');
      return { dryRun: true, tables, membership: [], ...followUps(routing) };
    }
    await client.query('commit');
    committed = true;

    const membership: MembershipReport[] = [];
    if (touched.size > 0) {
      const pool = databasePool({
        connectionString: targetUrl,
        max: 1,
        connectionTimeoutMillis: 5_000,
      });
      // An idle client terminated by the server (a restart, an operator's
      // drop) is not this command's failure; a query that needs it fails
      // on its own.
      pool.on('error', () => {});
      try {
        const db = createDb(pool);
        for (const workspaceId of [...touched].sort()) {
          const rebuilt = await db.tenant(workspaceId, async (tx) => {
            const result = await (options.rebuildMemberCache ?? rebuildMemberCache)(
              tx,
              workspaceId,
              { apply: true },
            );
            // Also restores into a database that has no such table.
            const { rows } = await tx.execute<{ stored: boolean }>(
              sql`select to_regclass('public.provider_workflows') is not null as stored`,
            );
            if (rows[0]?.stored) await followJourneyAccounts(tx, result.repointed);
            // Without events: a second run would take them for later activity.
            await sendLabelsHome(tx, { announce: false });
            return result;
          });
          membership.push({
            workspaceId,
            repointed: rebuilt.repointed.length,
            createdMembers: rebuilt.createdMembers.length,
            tombstoned: rebuilt.tombstoned.length,
          });
        }
      } finally {
        await pool.end().catch(() => undefined);
      }
    }
    return { dryRun: false, tables, membership, ...followUps(routing) };
  } catch (error) {
    script?.kill();
    if (!committed) await client.query('rollback').catch(() => undefined);
    const code = (error as { code?: string }).code;
    // A guard trigger refused a row (RAISE EXCEPTION, or a check_violation a
    // trigger raises): the archive does not follow this database. Nothing was
    // written; say which table, and what the trigger said about which row.
    if (!committed && applying !== undefined && (code === 'P0001' || code === '23514')) {
      const detail = error as { message?: string; table?: string; detail?: string };
      throw new CliError(
        'CONFIG',
        `${applying}: ${detail.message ?? 'a guard trigger refused a row'}${detail.detail ? ` (${detail.detail})` : ''}`,
        'A guard trigger refused moving this row to the archive’s version, so the archive does not follow this database. Nothing was written. Restore the nightly dump the archive follows, then apply it again.',
      );
    }
    if (code === '42501' && /row-level security/.test(String((error as Error).message))) {
      throw new CliError(
        'CONFIG',
        'this database role cannot write past row-level security',
        'Restore as the role `ocmgr restore` uses: the database owner with BYPASSRLS, or a superuser. The app role reads one workspace at a time and cannot put back another’s rows.',
      );
    }
    throw error;
  } finally {
    await client.end().catch(() => undefined);
  }
}
