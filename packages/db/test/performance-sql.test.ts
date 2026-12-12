import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { databaseUrl, freshDatabase, type TestDatabase } from './harness.js';

// A small psql script lexer: split only outside SQL quotes/comments. Keep this
// independent of PostgreSQL so broken quoting fails before anything is executed.
function statements(source: string): string[] {
  const result: string[] = [];
  const variables = new Map<string, string>();
  let statement = '';
  let i = 0;
  const finish = () => {
    if (statement.trim()) result.push(statement.trim());
    statement = '';
  };
  while (i < source.length) {
    const rest = source.slice(i);
    const meta = /^[ \t]*\\([^\n]*)/u.exec(rest);
    if ((i === 0 || source[i - 1] === '\n') && meta) {
      const command = meta[1] ?? '';
      const set = /^set\s+(\w+)\s+(.+)$/.exec(command);
      if (set) {
        const raw = set[2]?.trim() ?? '';
        variables.set(set[1] ?? '', raw.replace(/^(['"])(.*)\1$/, '$2'));
      }
      i += meta[0].length;
      continue;
    }
    if (rest.startsWith('--')) {
      const end = source.indexOf('\n', i);
      i = end < 0 ? source.length : end;
      statement += ' ';
      continue;
    }
    if (rest.startsWith('/*')) {
      let depth = 1;
      i += 2;
      while (i < source.length && depth) {
        if (source.startsWith('/*', i)) {
          depth++;
          i += 2;
        } else if (source.startsWith('*/', i)) {
          depth--;
          i += 2;
        } else i++;
      }
      if (depth) throw new Error('Unterminated SQL comment');
      statement += ' ';
      continue;
    }
    const dollar = /^(\$(?:[A-Za-z_][A-Za-z_0-9]*)?\$)/.exec(rest)?.[0];
    if (dollar) {
      const end = source.indexOf(dollar, i + dollar.length);
      if (end < 0) throw new Error('Unterminated SQL dollar quote');
      statement += source.slice(i, end + dollar.length);
      i = end + dollar.length;
      continue;
    }
    const quote = source[i];
    if (quote === "'" || quote === '"') {
      const start = i++;
      const escapeString = quote === "'" && /(?:^|\W)[eE]$/.test(source.slice(0, start));
      let closed = false;
      while (i < source.length) {
        if (escapeString && source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i++] !== quote) continue;
        if (source[i] === quote) {
          i++;
          continue;
        }
        closed = true;
        break;
      }
      if (!closed) throw new Error('Unterminated SQL quote');
      statement += source.slice(start, i);
      continue;
    }
    // psql :name, :'name' and :"name" substitutions, never PostgreSQL ::casts.
    const variable = source[i - 1] !== ':' && /^:(?:'(\w+)'|"(\w+)"|(\w+))/.exec(rest);
    if (variable) {
      const name = variable[1] ?? variable[2] ?? variable[3] ?? '';
      const value = variables.get(name);
      if (value === undefined) throw new Error(`Unset psql variable: ${name}`);
      statement += variable[1]
        ? `'${value.replaceAll("'", "''")}'`
        : variable[2]
          ? `"${value.replaceAll('"', '""')}"`
          : value;
      i += variable[0].length;
      continue;
    }
    if (source[i] === ';') finish();
    else statement += source[i];
    i++;
  }
  finish();
  return result;
}

it('splits diagnostic SQL without splitting literals, identifiers, dollar quotes or comments', () => {
  expect(
    statements(`\\set n 2
-- ignored ;
SELECT 'it''s;literal', "semi;colon", $$dollar;--literal$$, $tag$tag;literal$tag$;
/* outer ; /* nested ; */ comment */ SELECT :n::int, :'n', :"n";
\\q
`),
  ).toEqual([
    `SELECT 'it''s;literal', "semi;colon", $$dollar;--literal$$, $tag$tag;literal$tag$`,
    `SELECT 2::int, '2', "2"`,
  ]);
  expect(statements(String.raw`SELECT E'escaped\';semicolon'; SHOW max_connections;`)).toHaveLength(
    2,
  );
  expect(() => statements("SELECT 'unfinished")).toThrow('Unterminated');
  expect(() => statements('SELECT :missing')).toThrow('Unset psql variable');
});

describe.skipIf(databaseUrl() === null)('performance diagnostic SQL on PostgreSQL', () => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await freshDatabase();
    await db.superuser.query('CREATE EXTENSION IF NOT EXISTS pg_stat_statements');
  });
  afterAll(async () => {
    await db?.close();
  });

  for (const file of ['top-statements.sql', 'database-health.sql']) {
    it(`plans every statement in docs/performance/sql/${file}`, async () => {
      const sql = readFileSync(
        new URL(`../../../docs/performance/sql/${file}`, import.meta.url),
        'utf8',
      );
      let queries: string[];
      try {
        queries = statements(sql);
      } catch (cause) {
        throw new Error(`docs/performance/sql/${file}: cannot split SQL`, { cause });
      }
      expect(queries.length).toBeGreaterThan(0);
      for (const [index, query] of queries.entries()) {
        try {
          // EXPLAIN (without ANALYZE) resolves PG17 columns without invoking
          // pg_stat_statements, whose shared library is not preloaded in tests.
          await db.superuser.query(/^SHOW\b/i.test(query) ? query : `EXPLAIN ${query}`);
        } catch (cause) {
          throw new Error(`docs/performance/sql/${file}, statement ${index + 1}: ${query}`, {
            cause,
          });
        }
      }
    });
  }
});
