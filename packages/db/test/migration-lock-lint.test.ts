/**
 * Reject migrations that lock a large table for as long as they take.
 *
 * A `GENERATED ALWAYS AS (…) STORED` column rewrites every row under ACCESS
 * EXCLUSIVE, and an index build without `CONCURRENTLY` blocks every write to
 * the table while it builds. From {@link FIRST_LINTED} on, a migration may not
 *
 * - add a STORED generated column to a table it did not create itself,
 * - `CREATE INDEX` / `DROP INDEX` on one of {@link LARGE_TABLES} without
 *   `CONCURRENTLY` (which also needs `-- ocmgr:no-transaction` as its first
 *   line, because the runner otherwise wraps it in a transaction),
 *
 * and, on a table it did not create itself, it may not
 *
 * - `ADD CONSTRAINT … UNIQUE` / `PRIMARY KEY`, which builds the index under
 *   ACCESS EXCLUSIVE — build it `CONCURRENTLY` and attach it with
 *   `ADD CONSTRAINT … USING INDEX`,
 * - add a `FOREIGN KEY` or `CHECK` without `NOT VALID`, which scans the table
 *   under the lock — add it `NOT VALID`, then `VALIDATE CONSTRAINT`,
 * - add a column carrying an inline `UNIQUE`, `PRIMARY KEY`, `CHECK` or
 *   `REFERENCES`, which builds an index or scans the table the same way and
 *   cannot be written `NOT VALID` — add the column bare, then the constraint
 *   by one of the two routes above,
 * - change a column's type (`ALTER COLUMN … TYPE`), which rewrites the table —
 *   except the binary-coercible changes Postgres makes without a rewrite
 *   (`varchar(n)` → `varchar(m)` with m ≥ n, and `varchar`/`text` → `text` or
 *   an unbounded `varchar`), read against the column's type in the
 *   migrations before it,
 * - add a column whose default is volatile (`gen_random_uuid()`, `random()`,
 *   `clock_timestamp()`, `nextval(…)`), which rewrites it too,
 * - `SET NOT NULL` on one of {@link LARGE_TABLES} without a validated
 *   `CHECK (col IS NOT NULL)` behind it, since that scan runs under
 *   ACCESS EXCLUSIVE,
 *
 * `ALTER TYPE … ADD VALUE` is left alone: it locks the type, not a table, and
 * each migration commits on its own, so a value added in one is usable in the
 * next. Moving it out of the runner's transaction would only make the most
 * common migration shape (a new connector's `source_kind`) non-atomic, and a
 * use of the value inside the migration that adds it already fails loudly on
 * every database, the test one included.
 *
 * unless it carries `-- ocmgr:lock-ok <reason>` saying why the lock is
 * acceptable. docs/tenant-table-checklist.md states the rule.
 *
 * A text lint rather than a catalog check, because the harm is the statement
 * that runs on a populated production table, and a fresh test database has no
 * rows to make it slow.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MIGRATIONS_FOLDER } from '../src/migrate.js';

/** Every migration numbered at or above this is linted; 0125 and earlier have shipped. */
const FIRST_LINTED = 126;

/**
 * Tables large enough that a rewrite or a blocking index build is an outage:
 * one row per event, activity, observation, identity, key or audit entry.
 */
const LARGE_TABLES = new Set([
  'outbound_events',
  'activity_events',
  'observations',
  'identities',
  'identity_keys',
  'audit_events',
  'inbound_events',
]);

const OPT_OUT = /^--[ \t]*ocmgr:lock-ok[ \t]+\S.{9,}$/m;
const NO_TRANSACTION = /^-- ocmgr:no-transaction\r?\n/;
const NAME = String.raw`"?(?:public"?\."?)?(\w+)"?`;

/** Line comments out, so a comment that mentions a statement is not one. */
function statements(sql: string): string[] {
  return sql
    .split('--> statement-breakpoint')
    .map((s) => s.replace(/--[^\n]*/g, '').trim())
    .filter(Boolean);
}

/** Index name → table, from every CREATE INDEX in the folder, for DROP INDEX. */
function indexTables(sqls: readonly string[]): Map<string, string> {
  const map = new Map<string, string>();
  const create = new RegExp(
    String.raw`CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?${NAME}\s+ON\s+(?:ONLY\s+)?${NAME}`,
    'gi',
  );
  for (const sql of sqls) {
    for (const m of sql.matchAll(create)) if (m[1] && m[2]) map.set(m[1], m[2]);
  }
  return map;
}

/** A column name, quoted or not; a capture group. */
const COLUMN = String.raw`"?(\w+)"?`;
/** Functions whose default is evaluated per row, so ADD COLUMN rewrites. */
const VOLATILE =
  /\bDEFAULT\b[^,]*\b(?:gen_random_uuid|uuid_generate_v\d\w*|random|clock_timestamp|timeofday|nextval)\s*\(/i;

/**
 * Whether `SET NOT NULL` on `table.column` is backed by a CHECK added
 * `NOT VALID` and then validated, here or in an earlier migration: Postgres
 * then skips the full scan under ACCESS EXCLUSIVE.
 */
function checkBacked(history: string, table: string, column: string): boolean {
  const added = new RegExp(
    String.raw`ALTER\s+TABLE\s+(?:ONLY\s+)?${NAME}\s+ADD\s+CONSTRAINT\s+${NAME}\s+CHECK\s*\(\s*"?${column}"?\s+IS\s+NOT\s+NULL\s*\)\s*NOT\s+VALID`,
    'gi',
  );
  for (const m of history.matchAll(added)) {
    if (m[1] !== table || !m[2]) continue;
    const validated = new RegExp(
      String.raw`ALTER\s+TABLE\s+(?:ONLY\s+)?"?(?:public"?\."?)?${table}"?\s+VALIDATE\s+CONSTRAINT\s+"?${m[2]}"?`,
      'i',
    );
    if (validated.test(history)) return true;
  }
  return false;
}

/**
 * What is wrong with one migration's SQL; empty when nothing is. `earlier` is
 * the migrations before it, which a CHECK-backed `SET NOT NULL` may lean on.
 */
function lockViolations(sql: string, indexes: Map<string, string>, earlier = ''): string[] {
  if (OPT_OUT.test(sql)) return [];
  const found: string[] = [];
  const created = new Set<string>();
  const concurrent = /\bCONCURRENTLY\b/i.test(sql);
  if (concurrent && !NO_TRANSACTION.test(sql)) {
    found.push('uses CONCURRENTLY without `-- ocmgr:no-transaction` as its first line');
  }
  const seen: string[] = [];
  for (const statement of statements(sql)) {
    const table = new RegExp(String.raw`^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?${NAME}`, 'i');
    const t = statement.match(table)?.[1];
    if (t) created.add(t);
    const alter = statement.match(
      new RegExp(String.raw`^ALTER\s+TABLE\s+(?:ONLY\s+)?(?:IF\s+EXISTS\s+)?${NAME}`, 'i'),
    )?.[1];
    if (
      alter &&
      !created.has(alter) &&
      /\bADD\b[\s\S]*\bGENERATED\s+ALWAYS\s+AS\s*\([\s\S]*\)\s*STORED\b/i.test(statement)
    ) {
      found.push(`adds a STORED generated column to existing table ${alter} (a full rewrite)`);
    }
    if (alter && !created.has(alter))
      found.push(...alterViolations(statement, alter, sql, earlier, seen.join('\n')));
    const index = statement.match(
      new RegExp(
        String.raw`^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?:${NAME}\s+)?ON\s+(?:ONLY\s+)?${NAME}`,
        'i',
      ),
    );
    if (index && !index[1] && index[3] && LARGE_TABLES.has(index[3])) {
      found.push(`creates index ${index[2] ?? '(unnamed)'} on ${index[3]} without CONCURRENTLY`);
    }
    const drop = statement.match(
      new RegExp(String.raw`^DROP\s+INDEX\s+(CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?${NAME}`, 'i'),
    );
    if (drop && !drop[1] && drop[2]) {
      const on =
        indexes.get(drop[2]) ?? [...LARGE_TABLES].find((l) => drop[2]?.startsWith(`${l}_`));
      if (on && LARGE_TABLES.has(on)) {
        found.push(`drops index ${drop[2]} on ${on} without CONCURRENTLY`);
      }
    }
    seen.push(statement);
  }
  return found;
}

/**
 * Blocking ALTER TABLE shapes on a table this migration did not create.
 * `preceding` is this migration's statements before `statement`.
 */
function alterViolations(
  statement: string,
  table: string,
  sql: string,
  earlier: string,
  preceding = '',
): string[] {
  const found: string[] = [];
  const notValid = /\bNOT\s+VALID\b/i.test(statement);
  if (
    /\bADD\s+(?:CONSTRAINT\s+\S+\s+)?(?:UNIQUE|PRIMARY\s+KEY)\b/i.test(statement) &&
    !/\bUSING\s+INDEX\b/i.test(statement)
  ) {
    found.push(
      `adds a UNIQUE or PRIMARY KEY constraint to existing table ${table}, building its index under ACCESS EXCLUSIVE; CREATE UNIQUE INDEX CONCURRENTLY, then ADD CONSTRAINT … USING INDEX`,
    );
  }
  if (/\bADD\s+(?:CONSTRAINT\s+\S+\s+)?FOREIGN\s+KEY\b/i.test(statement) && !notValid) {
    found.push(
      `adds a FOREIGN KEY to existing table ${table} without NOT VALID, scanning it under the lock; add it NOT VALID, then VALIDATE CONSTRAINT`,
    );
  }
  if (/\bADD\s+(?:CONSTRAINT\s+\S+\s+)?CHECK\b/i.test(statement) && !notValid) {
    found.push(
      `adds a CHECK to existing table ${table} without NOT VALID, scanning it under the lock; add it NOT VALID, then VALIDATE CONSTRAINT`,
    );
  }
  for (const column of addedColumnClauses(statement)) {
    if (/\b(?:UNIQUE|PRIMARY\s+KEY)\b/i.test(column.clause)) {
      found.push(
        `adds ${table}.${column.name} with an inline UNIQUE or PRIMARY KEY, building its index under ACCESS EXCLUSIVE; add the column bare, CREATE UNIQUE INDEX CONCURRENTLY, then ADD CONSTRAINT … USING INDEX`,
      );
    }
    if (/\b(?:CHECK\s*\(|REFERENCES\b)/i.test(column.clause)) {
      found.push(
        `adds ${table}.${column.name} with an inline CHECK or REFERENCES, scanning the table under the lock; add the column bare, ADD CONSTRAINT … NOT VALID, then VALIDATE CONSTRAINT`,
      );
    }
  }
  for (const retype of statement.matchAll(
    new RegExp(
      String.raw`\bALTER\s+(?:COLUMN\s+)?${COLUMN}\s+(?:SET\s+DATA\s+)?TYPE\s+([^,;]*)`,
      'gi',
    ),
  )) {
    const column = retype[1] ?? '';
    const before = columnType(`${earlier}\n${preceding}`, table, column);
    if (before !== null && nonRewriting(before, retype[2] ?? '')) continue;
    found.push(
      `changes the type of ${table}.${column}, rewriting the table under ACCESS EXCLUSIVE; add a new column, backfill it in batches and switch readers to it`,
    );
  }
  if (/\bADD\s+(?:COLUMN\s+)?/i.test(statement) && VOLATILE.test(statement)) {
    found.push(
      `adds a column with a volatile default to existing table ${table}, rewriting it; add the column without a default, set the default, then backfill in batches`,
    );
  }
  if (LARGE_TABLES.has(table)) {
    for (const m of statement.matchAll(
      new RegExp(String.raw`\bALTER\s+(?:COLUMN\s+)?${COLUMN}\s+SET\s+NOT\s+NULL\b`, 'gi'),
    )) {
      if (m[1] && !checkBacked(`${earlier}\n${sql}`, table, m[1])) {
        found.push(
          `sets ${table}.${m[1]} NOT NULL, scanning the table under ACCESS EXCLUSIVE; ADD CONSTRAINT … CHECK (${m[1]} IS NOT NULL) NOT VALID, VALIDATE CONSTRAINT it, then SET NOT NULL`,
        );
      }
    }
  }
  return found;
}

/** Words that open a table constraint rather than a column after `ADD`. */
const TABLE_CONSTRAINT = /^(?:CONSTRAINT|UNIQUE|PRIMARY|CHECK|FOREIGN|EXCLUDE)$/i;

/**
 * Each `ADD [COLUMN] name type …` clause of one ALTER TABLE statement, up to
 * the next top-level comma, with quoted strings blanked so a default of
 * `'unique'` is not a constraint.
 */
function addedColumnClauses(statement: string): { name: string; clause: string }[] {
  const text = statement.replace(/'(?:[^']|'')*'/g, "''");
  const clauses: { name: string; clause: string }[] = [];
  const add = /\bADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?"?(\w+)"?/gi;
  for (const m of text.matchAll(add)) {
    const name = m[1] ?? '';
    if (TABLE_CONSTRAINT.test(name)) continue;
    let depth = 0;
    let end = text.length;
    for (let i = (m.index ?? 0) + m[0].length; i < text.length; i++) {
      const c = text[i];
      if (c === '(') depth++;
      else if (c === ')') depth--;
      else if ((c === ',' || c === ';') && depth === 0) {
        end = i;
        break;
      }
    }
    clauses.push({ name, clause: text.slice((m.index ?? 0) + m[0].length, end) });
  }
  return clauses;
}

/** A varchar/text type as `{ kind, limit }`; `null` for any other type. */
function stringType(type: string): { kind: 'varchar' | 'text'; limit: number | null } | null {
  const m = type
    .trim()
    .match(
      /^(?:"?(?:pg_catalog"?\."?)?)?(varchar|character\s+varying|text)"?\s*(?:\(\s*(\d+)\s*\))?$/i,
    );
  if (!m?.[1]) return null;
  const kind = m[1].toLowerCase() === 'text' ? 'text' : 'varchar';
  if (kind === 'text' && m[2]) return null;
  return { kind, limit: m[2] ? Number(m[2]) : null };
}

/**
 * Whether `before` → `after` is a change Postgres makes without rewriting the
 * table or scanning it: a varchar limit raised or removed, or a varchar/text
 * column becoming text. A `USING` clause, a collation or any other type is not.
 */
function nonRewriting(before: string, after: string): boolean {
  const from = stringType(before);
  const to = stringType(after);
  if (!from || !to) return false;
  if (to.limit === null) return true;
  return from.kind === 'varchar' && from.limit !== null && to.limit >= from.limit;
}

/**
 * The type `table.column` last had in `history`: its CREATE TABLE line, an
 * ADD COLUMN, or a later SET DATA TYPE, whichever comes last. `null` when the
 * history does not say, which keeps the type change refused.
 */
function columnType(history: string, table: string, column: string): string | null {
  const t = String.raw`"?(?:public"?\."?)?${table}"?`;
  const c = `"?${column}"?`;
  let best: { at: number; type: string } | null = null;
  const consider = (at: number, type: string | undefined) => {
    if (type !== undefined && (best === null || at > best.at)) best = { at, type: type.trim() };
  };
  const created = new RegExp(String.raw`CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?${t}\s*\(`, 'gi');
  for (const m of history.matchAll(created)) {
    const start = (m.index ?? 0) + m[0].length;
    let depth = 1;
    let end = start;
    while (end < history.length && depth > 0) {
      if (history[end] === '(') depth++;
      else if (history[end] === ')') depth--;
      end++;
    }
    const body = history.slice(start, end - 1);
    const line = body.match(
      new RegExp(
        String.raw`(?:^|,)\s*${c}\s+((?:character\s+varying|[\w".]+)(?:\s*\(\s*\d+\s*\))?)`,
        'i',
      ),
    );
    if (line) consider(m.index ?? 0, line[1]);
  }
  const alter = String.raw`ALTER\s+TABLE\s+(?:ONLY\s+)?(?:IF\s+EXISTS\s+)?${t}\s+`;
  const typeRe = String.raw`((?:character\s+varying|[\w".]+)(?:\s*\(\s*\d+\s*\))?)`;
  for (const m of history.matchAll(
    new RegExp(
      String.raw`${alter}ADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?${c}\s+${typeRe}`,
      'gi',
    ),
  ))
    consider(m.index ?? 0, m[1]);
  for (const m of history.matchAll(
    new RegExp(
      String.raw`${alter}ALTER\s+(?:COLUMN\s+)?${c}\s+(?:SET\s+DATA\s+)?TYPE\s+${typeRe}`,
      'gi',
    ),
  ))
    consider(m.index ?? 0, m[1]);
  return (best as { at: number; type: string } | null)?.type ?? null;
}

const files = readdirSync(MIGRATIONS_FOLDER)
  .filter((f) => /^\d{4}_.*\.sql$/.test(f))
  .sort();
const sql = new Map(files.map((f) => [f, readFileSync(join(MIGRATIONS_FOLDER, f), 'utf8')]));
const indexes = indexTables([...sql.values()]);
const file0125 = files.find((f) => f.startsWith('0125_'));

describe('migrations do not lock a large table for the length of a rewrite', () => {
  it.each(files.filter((f) => Number(f.slice(0, 4)) >= FIRST_LINTED))('%s', (f) => {
    const earlier = files
      .filter((e) => e < f)
      .map((e) => sql.get(e) ?? '')
      .join('\n');
    expect(lockViolations(sql.get(f) ?? '', indexes, earlier)).toEqual([]);
  });

  it('would have refused migration 0125, the one that shipped this shape', () => {
    expect(file0125).toBeDefined();
    const found = lockViolations(sql.get(file0125 ?? '') ?? '', indexes);
    expect(found).toEqual([
      'drops index outbound_events_pending_idx on outbound_events without CONCURRENTLY',
      'adds a STORED generated column to existing table outbound_events (a full rewrite)',
      'creates index outbound_events_pending_idx on outbound_events without CONCURRENTLY',
      'adds a CHECK to existing table outbound_events without NOT VALID, scanning it under the lock; add it NOT VALID, then VALIDATE CONSTRAINT',
    ]);
  });

  it('accepts the concurrent form, a new table, a small table and an explained opt-out', () => {
    const online = [
      '-- ocmgr:no-transaction',
      'DROP INDEX CONCURRENTLY IF EXISTS "outbound_events_pending_idx";--> statement-breakpoint',
      'CREATE INDEX CONCURRENTLY "outbound_events_pending_idx" ON "outbound_events" USING btree ("workspace_id");',
    ].join('\n');
    expect(lockViolations(online, indexes)).toEqual([]);
    const fresh =
      'CREATE TABLE "fresh" ("id" uuid, "n" int);--> statement-breakpoint\nALTER TABLE "fresh" ADD COLUMN "m" int GENERATED ALWAYS AS (n + 1) STORED;';
    expect(lockViolations(fresh, indexes)).toEqual([]);
    expect(lockViolations('CREATE INDEX "tags_name_idx" ON "tags" ("name");', indexes)).toEqual([]);
    const explained = `-- ocmgr:lock-ok the table is empty on every install at this release\n${sql.get(file0125 ?? '')}`;
    expect(lockViolations(explained, indexes)).toEqual([]);
    // An opt-out with no reason is not one.
    expect(
      lockViolations(`-- ocmgr:lock-ok\n${sql.get(file0125 ?? '')}`, indexes).length,
    ).toBeGreaterThan(0);
    // CONCURRENTLY inside the runner's transaction fails on a real database.
    expect(
      lockViolations('CREATE INDEX CONCURRENTLY "a_idx" ON "outbound_events" ("id");', indexes),
    ).toEqual(['uses CONCURRENTLY without `-- ocmgr:no-transaction` as its first line']);
  });

  it('names each blocking ALTER shape with its safe alternative, and accepts that alternative', () => {
    const cases: [string, string, string][] = [
      [
        'ALTER TABLE "members" ADD CONSTRAINT "members_x_unique" UNIQUE("x");',
        'CREATE UNIQUE INDEX CONCURRENTLY',
        'ALTER TABLE "members" ADD CONSTRAINT "members_x_unique" UNIQUE USING INDEX "members_x_idx";',
      ],
      [
        'ALTER TABLE "links" ADD CONSTRAINT "links_pkey" PRIMARY KEY("id");',
        'USING INDEX',
        'ALTER TABLE "links" ADD CONSTRAINT "links_pkey" PRIMARY KEY USING INDEX "links_id_idx";',
      ],
      [
        'ALTER TABLE "identities" ADD CONSTRAINT "identities_c_fk" FOREIGN KEY ("c") REFERENCES "public"."connections"("id") ON DELETE cascade ON UPDATE no action;',
        'NOT VALID, then VALIDATE CONSTRAINT',
        'ALTER TABLE "identities" ADD CONSTRAINT "identities_c_fk" FOREIGN KEY ("c") REFERENCES "public"."connections"("id") NOT VALID;--> statement-breakpoint\nALTER TABLE "identities" VALIDATE CONSTRAINT "identities_c_fk";',
      ],
      [
        'ALTER TABLE "members" ADD CONSTRAINT "members_n_check" CHECK ("n" > 0);',
        'NOT VALID, then VALIDATE CONSTRAINT',
        'ALTER TABLE "members" ADD CONSTRAINT "members_n_check" CHECK ("n" > 0) NOT VALID;',
      ],
      [
        'ALTER TABLE "activity_events" ALTER COLUMN "type" SET DATA TYPE varchar(64);',
        'add a new column, backfill it in batches',
        'ALTER TABLE "activity_events" ADD COLUMN "type_v2" varchar(64);',
      ],
      [
        'ALTER TABLE "observations" ADD COLUMN "token" uuid DEFAULT gen_random_uuid() NOT NULL;',
        'add the column without a default',
        'ALTER TABLE "observations" ADD COLUMN "token" uuid;--> statement-breakpoint\nALTER TABLE "observations" ALTER COLUMN "token" SET DEFAULT gen_random_uuid();',
      ],
      [
        'ALTER TABLE "audit_events" ALTER COLUMN "actor" SET NOT NULL;',
        'CHECK (actor IS NOT NULL) NOT VALID, VALIDATE CONSTRAINT it, then SET NOT NULL',
        [
          'ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_actor_nn" CHECK ("actor" IS NOT NULL) NOT VALID;',
          'ALTER TABLE "audit_events" VALIDATE CONSTRAINT "audit_events_actor_nn";',
          'ALTER TABLE "audit_events" ALTER COLUMN "actor" SET NOT NULL;',
        ].join('--> statement-breakpoint\n'),
      ],
      // The same index build or scan, written inline on ADD COLUMN.
      [
        'ALTER TABLE "members" ADD COLUMN "x" integer UNIQUE;',
        'CREATE UNIQUE INDEX CONCURRENTLY',
        'ALTER TABLE "members" ADD COLUMN "x" integer;',
      ],
      [
        'ALTER TABLE "links" ADD "seq" bigint CONSTRAINT "links_seq_pk" PRIMARY KEY;',
        'USING INDEX',
        'ALTER TABLE "links" ADD "seq" bigint;',
      ],
      [
        'ALTER TABLE "members" ADD COLUMN "n" integer DEFAULT 1 NOT NULL CHECK ("n" > 0);',
        'ADD CONSTRAINT … NOT VALID, then VALIDATE CONSTRAINT',
        'ALTER TABLE "members" ADD COLUMN "n" integer DEFAULT 1 NOT NULL;--> statement-breakpoint\nALTER TABLE "members" ADD CONSTRAINT "members_n_check" CHECK ("n" > 0) NOT VALID;',
      ],
      [
        'ALTER TABLE "identities" ADD COLUMN IF NOT EXISTS "c" uuid DEFAULT \'00000000-0000-0000-0000-000000000000\' REFERENCES "public"."connections"("id");',
        'ADD CONSTRAINT … NOT VALID, then VALIDATE CONSTRAINT',
        'ALTER TABLE "identities" ADD COLUMN IF NOT EXISTS "c" uuid;',
      ],
    ];
    for (const [blocking, hint, safe] of cases) {
      const found = lockViolations(blocking, indexes);
      expect(found, blocking).toHaveLength(1);
      expect(found[0], blocking).toContain(hint);
      expect(lockViolations(safe, indexes), safe).toEqual([]);
      // The explained opt-out still covers every shape.
      expect(
        lockViolations(
          `-- ocmgr:lock-ok the table holds one row per workspace\n${blocking}`,
          indexes,
        ),
      ).toEqual([]);
    }
    // A table the migration creates has no rows to lock, and a small table may
    // still SET NOT NULL directly.
    const fresh = [
      'CREATE TABLE "fresh" ("id" uuid, "n" int);',
      'ALTER TABLE "fresh" ADD CONSTRAINT "fresh_pkey" PRIMARY KEY("id");',
      'ALTER TABLE "fresh" ADD CONSTRAINT "fresh_c_fk" FOREIGN KEY ("id") REFERENCES "public"."members"("id");',
      'ALTER TABLE "fresh" ALTER COLUMN "n" SET DATA TYPE bigint;',
    ].join('--> statement-breakpoint\n');
    expect(lockViolations(fresh, indexes)).toEqual([]);
    expect(lockViolations('ALTER TABLE "tags" ALTER COLUMN "name" SET NOT NULL;', indexes)).toEqual(
      [],
    );
    // A CHECK validated by an earlier migration backs a later SET NOT NULL.
    const [check, validate, setNotNull] = [
      'ALTER TABLE "identities" ADD CONSTRAINT "identities_x_nn" CHECK ("x" IS NOT NULL) NOT VALID;',
      'ALTER TABLE "identities" VALIDATE CONSTRAINT "identities_x_nn";',
      'ALTER TABLE "identities" ALTER COLUMN "x" SET NOT NULL;',
    ];
    expect(lockViolations(setNotNull, indexes, `${check}\n${validate}`)).toEqual([]);
    expect(lockViolations(setNotNull, indexes, check)).toHaveLength(1);
    // Ordinary drizzle output on an existing table stays quiet — an enum value
    // added inside the runner's transaction included.
    for (const quiet of [
      'ALTER TYPE "public"."source_kind" ADD VALUE \'forum\';',
      'ALTER TABLE "outbound_events" ADD COLUMN "publish_claimed_at" timestamp with time zone;',
      'ALTER TABLE "members" ADD COLUMN "seen_at" timestamp with time zone DEFAULT now() NOT NULL;',
      'ALTER TABLE "members" ALTER COLUMN "note" DROP NOT NULL;',
      'ALTER TABLE "members" ALTER COLUMN "note" SET DEFAULT \'x\';',
      // A default that merely says "unique" is not a constraint.
      'ALTER TABLE "members" ADD COLUMN "mode" text DEFAULT \'unique, check (x)\' NOT NULL;',
    ])
      expect(lockViolations(quiet, indexes), quiet).toEqual([]);
  });

  // A binary-coercible type change does not rewrite the table.
  it('accepts a varchar widened or turned to text, read against the column history', () => {
    const history = [
      'CREATE TABLE "activity_events" (\n\t"id" uuid PRIMARY KEY NOT NULL,\n\t"kind" varchar(32) NOT NULL,\n\t"n" integer\n);',
      'ALTER TABLE "activity_events" ADD COLUMN "label" character varying(10);',
    ].join('\n--> statement-breakpoint\n');
    const retype = (column: string, type: string) =>
      `ALTER TABLE "activity_events" ALTER COLUMN "${column}" SET DATA TYPE ${type};`;
    for (const quiet of [
      retype('kind', 'varchar(64)'),
      retype('kind', 'varchar(32)'),
      retype('kind', 'varchar'),
      retype('kind', 'text'),
      retype('label', 'character varying(200)'),
      retype('label', 'text'),
    ])
      expect(lockViolations(quiet, indexes, history), quiet).toEqual([]);
    for (const rewrite of [
      retype('kind', 'varchar(16)'),
      retype('kind', 'text USING lower("kind")'),
      retype('n', 'bigint'),
      retype('n', 'text'),
      retype('missing', 'text'),
    ])
      expect(lockViolations(rewrite, indexes, history), rewrite).toHaveLength(1);
    // Without the history the old type is unknown, and the change is refused.
    expect(lockViolations(retype('kind', 'varchar(64)'), indexes)).toHaveLength(1);
    // A later change in the history is what the column is now: text → varchar(8) scans.
    const widened = `${history}\n${retype('kind', 'text')}`;
    expect(lockViolations(retype('kind', 'varchar(8)'), indexes, widened)).toHaveLength(1);
    expect(lockViolations(retype('kind', 'varchar'), indexes, widened)).toEqual([]);
    // Earlier statements of the same migration count as history too.
    const inOne = [
      'ALTER TABLE "members" ADD COLUMN "code" varchar(4);',
      'ALTER TABLE "members" ALTER COLUMN "code" SET DATA TYPE varchar(8);',
    ].join('--> statement-breakpoint\n');
    expect(lockViolations(inOne, indexes)).toEqual([]);
  });
});

/**
 * Contract after expand, in a later release.
 *
 * During a rolling deploy, the previous image still reads its columns until
 * it is replaced. The rule (docs/tenant-table-checklist.md, AGENTS.md ground
 * rule 5): a migration that removes or renames something the previous release's
 * code reads ships in a release *after* the one whose code stopped reading it.
 *
 * A text check cannot see which code a release reads, so this is the cheapest
 * honest one: from {@link FIRST_CONTRACT_LINTED} on, a migration that drops or
 * renames a column, or drops or renames a table, it did not create must say
 * which already-deployed release stopped reading it, on a line
 * `-- ocmgr:contract-after <release> <why>`: a commit sha, a `run-*` tag or a
 * `v*` tag, then a reason. Writing the line is the moment somebody checks.
 *
 * The same holds for the other things a running release still depends on:
 * an enum label renamed with `ALTER TYPE … RENAME VALUE` (an old image writes
 * the old label), a view, materialised view or function
 * dropped without being created again in the same migration (the analytics
 * views and functions are read by running code), a column's type changed to
 * anything but a widening of a varchar or text, and a table moved with
 * `SET SCHEMA`.
 */
const FIRST_CONTRACT_LINTED = 147;
const CONTRACT_AFTER =
  /^--[ \t]*ocmgr:contract-after[ \t]+(?:v\d+\.\d+\.\d+|run-\d{8}-\d{6}|[0-9a-f]{7,40})[ \t]+\S.{9,}$/m;

/** A possibly schema-qualified, possibly quoted name; one capture group. */
const QUALIFIED = String.raw`((?:"?\w+"?\.)?"?\w+"?)`;
const unquote = (name: string) =>
  name
    .replaceAll('"', '')
    .replace(/^public\./, '')
    .toLowerCase();

/**
 * Every statement of a migration, comments out. Drizzle's
 * `--> statement-breakpoint` separates generated statements, but a hand-written
 * chunk (0132, 0153: `GRANT …; SET LOCAL ROLE …; CREATE VIEW …; RESET ROLE;`)
 * holds several, so each chunk is split again on a top-level `;` — not one
 * inside a quoted string (an `E'…'` one with its backslash escapes too), a
 * quoted identifier, a block comment (nested, as Postgres nests them) or a
 * `$tag$` function body.
 *
 * What runs inside a body is not inspected: a `DO $$ … $$` block or an
 * `EXECUTE '…'` that drops something is invisible to this lint, so a migration
 * that needs one says what it removes on a `contract-after` line by hand.
 */
function sqlStatements(sql: string): string[] {
  const out: string[] = [];
  for (const chunk of sql.split('--> statement-breakpoint')) {
    let current = '';
    let i = 0;
    while (i < chunk.length) {
      const c = chunk[i] as string;
      if (c === '-' && chunk[i + 1] === '-') {
        const end = chunk.indexOf('\n', i);
        i = end === -1 ? chunk.length : end;
        continue;
      }
      if (c === '/' && chunk[i + 1] === '*') {
        let depth = 1;
        let j = i + 2;
        while (j < chunk.length && depth > 0) {
          if (chunk[j] === '/' && chunk[j + 1] === '*') {
            depth++;
            j += 2;
          } else if (chunk[j] === '*' && chunk[j + 1] === '/') {
            depth--;
            j += 2;
          } else j++;
        }
        current += ' ';
        i = j;
        continue;
      }
      // An escape string: a backslash escapes the next character, quote included.
      if ((c === 'E' || c === 'e') && chunk[i + 1] === "'" && !/\w/.test(chunk[i - 1] ?? '')) {
        let j = i + 2;
        while (j < chunk.length) {
          if (chunk[j] === '\\') j += 2;
          else if (chunk[j] === "'" && chunk[j + 1] === "'") j += 2;
          else if (chunk[j] === "'") break;
          else j++;
        }
        current += chunk.slice(i, j + 1);
        i = j + 1;
        continue;
      }
      if (c === "'" || c === '"') {
        let j = i + 1;
        while (j < chunk.length) {
          if (chunk[j] === c && chunk[j + 1] === c) j += 2;
          else if (chunk[j] === c) break;
          else j++;
        }
        current += chunk.slice(i, j + 1);
        i = j + 1;
        continue;
      }
      const tag = c === '$' ? /^\$(?:[A-Za-z_]\w*)?\$/.exec(chunk.slice(i))?.[0] : undefined;
      if (tag !== undefined) {
        const close = chunk.indexOf(tag, i + tag.length);
        const end = close === -1 ? chunk.length : close + tag.length;
        current += chunk.slice(i, end);
        i = end;
        continue;
      }
      if (c === ';') {
        if (current.trim()) out.push(current.trim());
        current = '';
      } else current += c;
      i++;
    }
    if (current.trim()) out.push(current.trim());
  }
  return out;
}

/** Split on commas outside parentheses: a DROP list, a SELECT list, an argument list. */
function topLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const c of text) {
    if (c === '(') depth++;
    else if (c === ')') depth--;
    if (c === ',' && depth === 0) {
      parts.push(current);
      current = '';
    } else current += c;
  }
  parts.push(current);
  return parts.map((p) => p.trim()).filter(Boolean);
}

/** Types whose name is several words, so the first word of an argument is not its name. */
const MULTIWORD_TYPE =
  /^(?:double|character|char|varchar|timestamp|timestamptz|time|bit|interval|national|setof)\b/;
/** Postgres's own spellings of one type, so `f(int)` and `f(integer)` are one function. */
const TYPE_ALIASES: Record<string, string> = {
  int: 'integer',
  int4: 'integer',
  int8: 'bigint',
  int2: 'smallint',
  float8: 'double precision',
  float4: 'real',
  bool: 'boolean',
  varchar: 'character varying',
  char: 'character',
  timestamptz: 'timestamp with time zone',
  timestamp: 'timestamp without time zone',
  timetz: 'time with time zone',
  decimal: 'numeric',
};
/** `f(a int, b text)` → `f(integer,text)`: a function's identity is its name and argument types. */
function signature(name: string, args: string | undefined): string {
  if (args === undefined) return unquote(name);
  const types = topLevel(args).map((arg) => {
    const plain = arg
      .replace(/\s+(?:DEFAULT\b|=).*$/is, '')
      .replace(/^(?:IN|OUT|INOUT|VARIADIC)\s+/i, '')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, ' ');
    const words = plain.split(' ');
    const type = words.length > 1 && !MULTIWORD_TYPE.test(plain) ? words.slice(1).join(' ') : plain;
    return TYPE_ALIASES[type] ?? type;
  });
  return `${unquote(name)}(${types.join(',')})`;
}

/** A view's output column names, from its SELECT list; null when it cannot be read. */
function viewColumns(definition: string): string[] | null {
  const select = /\bAS\s+SELECT\s+(?:DISTINCT\s+)?([\s\S]*)$/i.exec(definition)?.[1];
  if (select === undefined) return null;
  let depth = 0;
  let end = select.length;
  for (let i = 0; i < select.length; i++) {
    const c = select[i];
    if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (depth === 0 && /^\s+FROM\b/i.test(select.slice(i))) {
      end = i;
      break;
    }
  }
  const columns = topLevel(select.slice(0, end)).map((item) => {
    const alias = /\bAS\s+"?(\w+)"?\s*$/i.exec(item)?.[1];
    if (alias) return alias.toLowerCase();
    const last = /(?:^|\.)"?(\w+)"?\s*$/.exec(item)?.[1];
    return last?.toLowerCase() ?? '';
  });
  return columns.every(Boolean) ? columns : null;
}

/** The last definition of view `name` in `history`, as its CREATE statement. */
function lastViewDefinition(history: readonly string[], name: string): string | undefined {
  let found: string | undefined;
  for (const statement of history) {
    const m = new RegExp(
      String.raw`^CREATE\s+(?:OR\s+REPLACE\s+)?(?:MATERIALIZED\s+)?VIEW\s+(?:IF\s+NOT\s+EXISTS\s+)?${QUALIFIED}`,
      'i',
    ).exec(statement);
    if (m?.[1] && unquote(m[1]) === name) found = statement;
  }
  return found;
}

function contractViolations(sql: string, earlier = ''): string[] {
  if (CONTRACT_AFTER.test(sql)) return [];
  const found: string[] = [];
  const all = sqlStatements(sql);
  const history = sqlStatements(earlier);
  const created = new Set<string>();
  // What this migration creates: a view, function, type or schema it creates
  // (again) is replaced, not removed — checked below for what the replacement
  // gives up.
  const views = new Map<string, string>();
  const functions = new Set<string>();
  const functionNames = new Set<string>();
  const createdTypes = new Set<string>();
  const createdSchemas = new Set<string>();
  for (const statement of all) {
    const view = new RegExp(
      String.raw`^CREATE\s+(?:OR\s+REPLACE\s+)?(?:MATERIALIZED\s+)?VIEW\s+(?:IF\s+NOT\s+EXISTS\s+)?${QUALIFIED}`,
      'i',
    ).exec(statement);
    if (view?.[1]) views.set(unquote(view[1]), statement);
    const fn = new RegExp(
      String.raw`^CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+${QUALIFIED}\s*\(`,
      'i',
    ).exec(statement);
    if (fn?.[1]) {
      const open = (fn.index ?? 0) + fn[0].length;
      let depth = 1;
      let close = open;
      while (close < statement.length && depth > 0) {
        if (statement[close] === '(') depth++;
        else if (statement[close] === ')') depth--;
        close++;
      }
      const args = statement.slice(open, close - 1);
      functions.add(signature(fn[1], args));
      // Adding trailing DEFAULT arguments preserves calls to the shorter signature.
      // The old overload must be dropped or those calls become ambiguous.
      const parameters = topLevel(args);
      while (parameters.length && /\bDEFAULT\b|=/i.test(parameters.at(-1) ?? '')) {
        parameters.pop();
        functions.add(signature(fn[1], parameters.join(', ')));
      }
      functionNames.add(unquote(fn[1]));
    }
    const type = new RegExp(String.raw`^CREATE\s+TYPE\s+${QUALIFIED}`, 'i').exec(statement);
    if (type?.[1]) createdTypes.add(unquote(type[1]));
    const schemaMade = /^CREATE\s+SCHEMA\s+(?:IF\s+NOT\s+EXISTS\s+)?"?(\w+)"?/i.exec(statement);
    if (schemaMade?.[1]) createdSchemas.add(schemaMade[1].toLowerCase());
  }
  const seen: string[] = [];
  for (const statement of all) {
    const preceding = seen.join('\n');
    seen.push(statement);
    const renamedValue = statement.match(
      new RegExp(String.raw`^ALTER\s+TYPE\s+${QUALIFIED}\s+RENAME\s+VALUE\s+'([^']*)'`, 'i'),
    );
    if (renamedValue?.[1])
      found.push(`renames enum value ${unquote(renamedValue[1])}.'${renamedValue[2]}'`);
    const alterType = new RegExp(
      String.raw`^ALTER\s+TYPE\s+${QUALIFIED}\s+(RENAME\s+TO|SET\s+SCHEMA)\b`,
      'i',
    ).exec(statement);
    if (alterType?.[1] && alterType[2])
      found.push(
        /^RENAME/i.test(alterType[2])
          ? `renames type ${unquote(alterType[1])}`
          : `moves type ${unquote(alterType[1])} to another schema`,
      );
    const alterView = new RegExp(
      String.raw`^ALTER\s+(?:MATERIALIZED\s+)?VIEW\s+(?:IF\s+EXISTS\s+)?${QUALIFIED}\s+(RENAME\s+COLUMN|RENAME\s+TO|SET\s+SCHEMA)\b`,
      'i',
    ).exec(statement);
    if (alterView?.[1] && alterView[2]) {
      const what = alterView[2].toUpperCase().replace(/\s+/g, ' ');
      found.push(
        what === 'RENAME COLUMN'
          ? `renames a column of view ${unquote(alterView[1])}`
          : what === 'RENAME TO'
            ? `renames view ${unquote(alterView[1])}`
            : `moves view ${unquote(alterView[1])} to another schema`,
      );
    }
    const drop =
      /^DROP\s+(MATERIALIZED\s+VIEW|VIEW|FUNCTION|TYPE|SCHEMA|TABLE)\s+(?:IF\s+EXISTS\s+)?([\s\S]*?)\s*(?:\b(?:CASCADE|RESTRICT))?\s*$/i.exec(
        statement,
      );
    if (drop?.[1] && drop[2]) {
      const kind = drop[1].toLowerCase().replace(/\s+/g, ' ');
      for (const item of topLevel(drop[2])) {
        const m = new RegExp(String.raw`^${QUALIFIED}\s*(?:\(([\s\S]*)\))?$`).exec(item);
        if (!m?.[1]) continue;
        const name = unquote(m[1]);
        if (kind === 'table') {
          if (!created.has(name)) found.push(`drops table ${name}`);
        } else if (kind === 'type') {
          if (!createdTypes.has(name)) found.push(`drops type ${name}`);
        } else if (kind === 'schema') {
          if (!createdSchemas.has(name)) found.push(`drops schema ${name}`);
        } else if (kind === 'function') {
          const replaced =
            m[2] === undefined ? functionNames.has(name) : functions.has(signature(m[1], m[2]));
          if (!replaced)
            found.push(`drops function ${m[2] === undefined ? name : signature(m[1], m[2])}`);
        } else {
          const again = views.get(name);
          if (again === undefined) {
            found.push(`drops ${kind} ${name}`);
            continue;
          }
          // Re-created: a narrower column list is still a contract change.
          const before = lastViewDefinition([...history, ...seen.slice(0, -1)], name);
          const was = before === undefined ? null : viewColumns(before);
          const now = viewColumns(again);
          if (was === null || now === null)
            found.push(`drops and re-creates ${kind} ${name}, whose columns cannot be compared`);
          else {
            const lost = was.filter((c) => !now.includes(c));
            if (lost.length > 0)
              found.push(`re-creates ${kind} ${name} without ${lost.join(', ')}`);
          }
        }
      }
    }
    const t = statement.match(
      new RegExp(String.raw`^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?${NAME}`, 'i'),
    )?.[1];
    if (t) created.add(t.toLowerCase());
    const alter = statement.match(
      new RegExp(String.raw`^ALTER\s+TABLE\s+(?:ONLY\s+)?(?:IF\s+EXISTS\s+)?${NAME}`, 'i'),
    )?.[1];
    if (!alter || created.has(alter.toLowerCase())) continue;
    for (const m of statement.matchAll(
      new RegExp(String.raw`\bDROP\s+(?:COLUMN\s+)?(?:IF\s+EXISTS\s+)?${COLUMN}`, 'gi'),
    )) {
      if (m[1] && !/^(?:CONSTRAINT|DEFAULT|NOT|IDENTITY|EXPRESSION)$/i.test(m[1]))
        found.push(`drops column ${alter}.${m[1]}`);
    }
    for (const m of statement.matchAll(
      new RegExp(String.raw`\bRENAME\s+(?:COLUMN\s+)?${COLUMN}\s+TO\b`, 'gi'),
    )) {
      if (m[1] && m[1].toUpperCase() !== 'CONSTRAINT')
        found.push(`renames column ${alter}.${m[1]}`);
    }
    if (/\bRENAME\s+TO\b/i.test(statement)) found.push(`renames table ${alter}`);
    if (/\bSET\s+SCHEMA\b/i.test(statement)) found.push(`moves table ${alter} to another schema`);
    for (const retype of statement.matchAll(
      new RegExp(
        String.raw`\bALTER\s+(?:COLUMN\s+)?${COLUMN}\s+(?:SET\s+DATA\s+)?TYPE\s+([^,;]*)`,
        'gi',
      ),
    )) {
      const column = retype[1] ?? '';
      const before = columnType(`${earlier}\n${preceding}`, alter, column);
      if (before !== null && nonRewriting(before, retype[2] ?? '')) continue;
      found.push(`changes the type of ${alter}.${column}`);
    }
  }
  return found.map(
    (what) =>
      `${what}; ship it in a release after the one whose code stopped reading it, and say which on a line \`-- ocmgr:contract-after <sha|run-tag|v-tag> <why>\``,
  );
}

describe('a contract migration names the earlier release that stopped reading', () => {
  it.each(files.filter((f) => Number(f.slice(0, 4)) >= FIRST_CONTRACT_LINTED))('%s', (f) => {
    const earlier = files
      .filter((e) => e < f)
      .map((e) => sql.get(e) ?? '')
      .join('\n');
    expect(contractViolations(sql.get(f) ?? '', earlier)).toEqual([]);
  });

  it('would have stopped 0146, which dropped columns in the release that stopped reading them', () => {
    const file0146 = files.find((f) => f.startsWith('0146_'));
    expect(file0146).toBeDefined();
    expect(contractViolations(sql.get(file0146 ?? '') ?? '').map((v) => v.split(';')[0])).toEqual([
      'drops column workspace_settings.tone_provider',
      'drops column workspace_settings.tone_cap_calls',
      'drops column workspace_settings.judgment_provider',
      'drops column workspace_settings.judgment_cap_calls',
    ]);
  });

  it('accepts a named release with a reason, a table it creates, and a constraint drop', () => {
    const drop = 'ALTER TABLE "members" DROP COLUMN "legacy";';
    expect(contractViolations(drop)).toHaveLength(1);
    for (const ref of ['9418dce0', 'run-20261003-101328', 'v1.4.0'])
      expect(
        contractViolations(
          `-- ocmgr:contract-after ${ref} stopped reading members.legacy\n${drop}`,
        ),
      ).toEqual([]);
    // A release with no reason, or no release, is not an answer.
    expect(contractViolations(`-- ocmgr:contract-after 9418dce0\n${drop}`)).toHaveLength(1);
    expect(contractViolations(`-- ocmgr:contract-after soon, I promise\n${drop}`)).toHaveLength(1);
    for (const shape of [
      'DROP TABLE "old_things";',
      'ALTER TABLE "members" RENAME COLUMN "a" TO "b";',
      'ALTER TABLE "members" RENAME TO "people";',
      'ALTER TABLE "members" DROP "legacy";',
    ])
      expect(contractViolations(shape), shape).toHaveLength(1);
    for (const quiet of [
      'CREATE TABLE "fresh" ("id" uuid);--> statement-breakpoint\nALTER TABLE "fresh" DROP COLUMN "id";',
      'ALTER TABLE "members" DROP CONSTRAINT "members_x";',
      'ALTER TABLE "members" ALTER COLUMN "note" DROP NOT NULL;',
      'ALTER TABLE "members" ALTER COLUMN "note" DROP DEFAULT;',
      'ALTER TABLE "members" RENAME CONSTRAINT "a" TO "b";',
      'DROP INDEX "members_x_idx";',
    ])
      expect(contractViolations(quiet), quiet).toEqual([]);
  });

  it('names an enum relabel, a dropped view or function, a narrowed type and a moved table', () => {
    const history = [
      'CREATE TABLE "members" ("id" uuid, "code" varchar(8), "note" text, "n" integer);',
      'CREATE VIEW analytics.events WITH (security_barrier=true) AS SELECT e.id AS event_id, e.title FROM public.community_events e;',
    ].join('--> statement-breakpoint\n');
    for (const [shape, what] of [
      [
        `ALTER TYPE "public"."source_kind" RENAME VALUE 'slack' TO 'slack_api';`,
        'renames enum value source_kind',
      ],
      ['DROP VIEW analytics.events;', 'drops view analytics.events'],
      ['DROP VIEW IF EXISTS "analytics"."events";', 'drops view analytics.events'],
      [
        'DROP MATERIALIZED VIEW analytics_private.daily_activity;',
        'drops materialized view analytics_private.daily_activity',
      ],
      ['DROP FUNCTION analytics_private.refresh();', 'drops function analytics_private.refresh'],
      [
        'ALTER TABLE "members" ALTER COLUMN "code" SET DATA TYPE varchar(4);',
        'changes the type of members.code',
      ],
      [
        'ALTER TABLE "members" ALTER COLUMN "note" TYPE integer USING note::integer;',
        'changes the type of members.note',
      ],
      ['ALTER TABLE "members" ALTER COLUMN "n" TYPE bigint;', 'changes the type of members.n'],
      ['ALTER TABLE "members" SET SCHEMA archive;', 'moves table members to another schema'],
    ] as const) {
      const found = contractViolations(shape, history);
      expect(found, shape).toHaveLength(1);
      expect(found[0], shape).toContain(what);
      expect(
        contractViolations(
          `-- ocmgr:contract-after v1.4.0 the release that stopped reading it\n${shape}`,
          history,
        ),
        shape,
      ).toEqual([]);
    }
    for (const quiet of [
      // Replaced in the same migration, not removed.
      'DROP VIEW analytics.events;--> statement-breakpoint\nCREATE VIEW analytics.events AS select 1 as event_id, 2 as title;',
      'DROP FUNCTION analytics_private.refresh();--> statement-breakpoint\nCREATE OR REPLACE FUNCTION analytics_private.refresh() RETURNS void AS $$ $$ LANGUAGE sql;',
      // A widening an old release cannot notice.
      'ALTER TABLE "members" ALTER COLUMN "code" SET DATA TYPE varchar(16);',
      'ALTER TABLE "members" ALTER COLUMN "code" SET DATA TYPE text;',
      `ALTER TYPE "public"."source_kind" ADD VALUE 'zoom';`,
      'CREATE TABLE "fresh" ("id" uuid);--> statement-breakpoint\nALTER TABLE "fresh" ALTER COLUMN "id" TYPE text;',
    ])
      expect(contractViolations(quiet, history), quiet).toEqual([]);
  });

  // Hand-written chunks hold several statements, a DROP may name several
  // objects, and a replacement can still give something up.
  it('accepts trailing defaults as compatible function replacement, but not required arguments', () => {
    const drop = 'DROP FUNCTION lock_workspace(uuid);';
    expect(
      contractViolations(
        `${drop} CREATE FUNCTION lock_workspace(ws uuid, shared boolean DEFAULT false) RETURNS void LANGUAGE plpgsql AS $$ BEGIN END $$;`,
      ),
    ).toEqual([]);
    expect(
      contractViolations(
        `${drop} CREATE FUNCTION lock_workspace(ws uuid, shared boolean) RETURNS void LANGUAGE plpgsql AS $$ BEGIN END $$;`,
      ),
    ).toHaveLength(1);
    expect(
      contractViolations(
        `${drop} CREATE FUNCTION lock_workspace(ws text, shared boolean DEFAULT false) RETURNS void LANGUAGE plpgsql AS $$ BEGIN END $$;`,
      ),
    ).toHaveLength(1);
  });

  it('reads every statement of a hand-written chunk, every name in a DROP, and what a replacement drops', () => {
    const history = [
      "CREATE VIEW analytics.events WITH (security_barrier=true) AS\n SELECT e.id AS event_id, e.connection_id, c.kind::text AS source, e.title,\n md5(e.connection_id::text || ':' || e.thread_ref) AS thread_id\n FROM public.community_events e JOIN public.connections c ON c.id=e.connection_id;",
      'CREATE VIEW analytics.a AS SELECT 1 AS x FROM public.members;',
      'CREATE FUNCTION f(n int) RETURNS int AS $$ select 1; $$ LANGUAGE sql;',
    ].join('--> statement-breakpoint\n');
    const flagged = (sql: string) => contractViolations(sql, history).map((v) => v.split(';')[0]);
    // The shape 0132 and 0153 are written in: one chunk, several statements.
    expect(
      flagged(
        'GRANT CREATE ON SCHEMA analytics TO ocmgr_analytics;\nSET LOCAL ROLE ocmgr_analytics;\nDROP VIEW analytics.events;\nRESET ROLE;',
      ),
    ).toEqual(['drops view analytics.events']);
    expect(flagged('DROP VIEW analytics.a, analytics.events;')).toEqual([
      'drops view analytics.a',
      'drops view analytics.events',
    ]);
    // Dropped and re-created with fewer columns is still a contract change.
    expect(
      flagged(
        'DROP VIEW analytics.events;\nCREATE VIEW analytics.events AS SELECT e.id AS event_id, e.title FROM public.community_events e;',
      ),
    ).toEqual(['re-creates view analytics.events without connection_id, source, thread_id']);
    // The same columns, or more, is a replacement.
    expect(
      flagged(
        'DROP VIEW analytics.events;\nCREATE VIEW analytics.events AS SELECT e.id AS event_id, e.connection_id, c.kind::text AS source, e.title, md5(e.thread_ref) AS thread_id, 1 AS extra FROM public.community_events e JOIN public.connections c ON c.id=e.connection_id;',
      ),
    ).toEqual([]);
    for (const [shape, what] of [
      [
        'ALTER VIEW analytics.events RENAME COLUMN title TO name;',
        'renames a column of view analytics.events',
      ],
      [
        'ALTER VIEW analytics.events RENAME TO analytics.happenings;',
        'renames view analytics.events',
      ],
      [
        'ALTER MATERIALIZED VIEW analytics_private.daily_activity SET SCHEMA archive;',
        'moves view analytics_private.daily_activity to another schema',
      ],
      ['ALTER TYPE "public"."source_kind" RENAME TO "kinds";', 'renames type source_kind'],
      ['DROP TYPE "public"."source_kind";', 'drops type source_kind'],
      ['DROP SCHEMA analytics_private CASCADE;', 'drops schema analytics_private'],
      [
        'DROP FUNCTION f(int);\nCREATE FUNCTION f(n text) RETURNS int AS $$ select 1; $$ LANGUAGE sql;',
        'drops function f(integer)',
      ],
    ] as const)
      expect(flagged(shape), shape).toEqual([what]);
    // A `;` inside a function body or a string is not the end of a statement.
    expect(
      flagged(
        "CREATE FUNCTION g() RETURNS text AS $body$ select 'DROP VIEW analytics.events;'; $body$ LANGUAGE sql;\nSELECT 'DROP TABLE members;';",
      ),
    ).toEqual([]);
    // An escape string, a block comment (with a quote or a `;` in it)
    // and a type alias do not fool the splitter.
    expect(flagged("SELECT E'it\\'s; DROP VIEW analytics.events'; DROP VIEW analytics.b;")).toEqual(
      ['drops view analytics.b'],
    );
    expect(flagged('/* ; */ DROP VIEW analytics.events;')).toEqual(['drops view analytics.events']);
    expect(flagged("/* it's */ DROP VIEW analytics.events;")).toEqual([
      'drops view analytics.events',
    ]);
    expect(flagged('/* a /* nested ; */ comment */ SELECT 1;')).toEqual([]);
    expect(
      flagged(
        'DROP FUNCTION f(int);\nCREATE FUNCTION f(n integer) RETURNS int AS $$ select 1; $$ LANGUAGE sql;',
      ),
    ).toEqual([]);
    expect(
      flagged(
        'DROP FUNCTION f(int4);\nCREATE FUNCTION f(n bigint) RETURNS int AS $$ select 1; $$ LANGUAGE sql;',
      ),
    ).toEqual(['drops function f(integer)']);
    // Re-created with the same argument types (names may differ) is a replacement.
    expect(
      flagged(
        'DROP FUNCTION f(int);\nCREATE OR REPLACE FUNCTION f(m int) RETURNS int AS $$ select 2; $$ LANGUAGE sql;',
      ),
    ).toEqual([]);
  });
});
