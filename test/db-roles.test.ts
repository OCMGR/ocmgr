/**
 * The Postgres role names must agree across source files and SQL migrations.
 *
 * Every role this instance uses is a constant in `@ocmgr/db` — `APP_ROLE`,
 * `REDACTOR_ROLE`, `KEY_RESOLVER_ROLE`, `SWEEPER_ROLE`, `AUTH_ROLE` and
 * `BACKUP_ROLE` in `tenant.ts`, `OUTPOST_ROLE` in `migrate.ts`. SQL migrations
 * cannot import a TypeScript constant, so their copies need to be checked.
 *
 * Nothing in this file touches a database or a build — it reads the source of
 * each and compares the strings to keep the names in sync.
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { ROOT, read } from './workspace.js';

const constants = (file: string): Map<string, string> =>
  new Map(
    [...read(file).matchAll(/^export const (\w+_ROLE) = '(ocmgr_\w+)';$/gm)].map((m) => [
      m[1] as string,
      m[2] as string,
    ]),
  );

const TENANT = 'packages/db/src/tenant.ts';
const MIGRATE = 'packages/db/src/migrate.ts';
const roles = new Map([...constants(TENANT), ...constants(MIGRATE)]);

describe('the Postgres role names', () => {
  it('are all declared in @ocmgr/db', () => {
    // The floor. A regexp that stopped matching would make everything below
    // pass against an empty map.
    expect([...roles.keys()].sort()).toEqual([
      'APP_ROLE',
      'AUTH_ROLE',
      'BACKUP_ROLE',
      'KEY_RESOLVER_ROLE',
      'OUTPOST_ROLE',
      'REDACTOR_ROLE',
      'SWEEPER_ROLE',
    ]);
    expect(roles.get('APP_ROLE')).toBe('ocmgr_app');
  });

  /**
   * The literal, anywhere but the file that declares it. A role name used as a
   * *value* somewhere else is a copy that has to be found by hand the next time
   * one of them changes.
   *
   * Prose is left alone: a comment or a hint naming `ocmgr_app` explains what
   * the reader is looking at, and rewriting those into interpolations would
   * make the explanation worse. What is caught is a quoted string that is
   * nothing but a role name.
   */
  it('appear as a bare string literal only where they are declared', () => {
    const sources = (dir: string): string[] =>
      readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) =>
        e.isDirectory()
          ? sources(`${dir}/${e.name}`)
          : e.name.endsWith('.ts')
            ? [`${dir}/${e.name}`]
            : [],
      );
    const files = [
      ...sources('packages').filter((f) => /\/src\//.test(f) && !f.includes('/node_modules/')),
      ...sources('apps').filter((f) => /\/src\//.test(f) && !f.includes('/node_modules/')),
    ];
    expect(files.length, 'no sources found to walk').toBeGreaterThan(50);

    const names = new Set(roles.values());
    const copies: string[] = [];
    for (const file of files) {
      if (file === TENANT || file === MIGRATE) continue;
      for (const m of read(file).matchAll(/(['"])(ocmgr_\w+)\1/g)) {
        if (names.has(m[2] as string)) copies.push(`${file}: ${m[0]}`);
      }
    }
    expect(copies, 'import the constant from @ocmgr/db instead').toEqual([]);
  });

  it('changes memo-bearing transaction roles only through setRole', () => {
    const rawClients = new Map([
      ['packages/auth/src/config.ts', 'Dedicated auth PoolClient, no Drizzle plan memo'],
      ['packages/db/src/migrate.ts', 'Migration precondition PoolClient, no plan memo'],
      [
        'packages/db/src/drill.ts',
        'Operator probe on dedicated raw pg.Clients and throwaway roles, no plan memo',
      ],
      ['packages/cli/src/doctor/checks.ts', 'Role probe on a raw PoolClient'],
      ['packages/cli/src/commands/backup.ts', 'Dump role on a raw PoolClient'],
      ['packages/cli/src/commands/restore.ts', 'Restore verification on a raw PoolClient'],
      [
        'packages/cli/src/commands/restore-decisions.ts',
        'Decisions overlay on a raw pg.Client: redactor erasure of note revisions, no plan memo',
      ],
    ]);
    const sources = (dir: string): string[] =>
      readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) =>
        e.name === 'node_modules' || e.name === 'dist'
          ? []
          : e.isDirectory()
            ? sources(`${dir}/${e.name}`)
            : e.name.endsWith('.ts') && dir.includes('/src')
              ? [`${dir}/${e.name}`]
              : [],
      );
    const offenders: string[] = [];
    for (const file of [...sources('packages'), ...sources('apps')]) {
      if (file === 'packages/db/src/plan-recovery.ts' || rawClients.has(file)) continue;
      const scanner = ts.createScanner(
        ts.ScriptTarget.Latest,
        true,
        ts.LanguageVariant.Standard,
        read(file),
      );
      const tokens: string[] = [];
      while (scanner.scan() !== ts.SyntaxKind.EndOfFileToken) tokens.push(scanner.getTokenText());
      if (/\bset\s+(?:local\s+)?role\b|set_config\s*\(\s*['"]role['"]/i.test(tokens.join(' ')))
        offenders.push(file);
    }
    expect(
      offenders,
      'use setRole(tx, role), which changes SQL and the probe namespace together',
    ).toEqual([]);
  });

  /** SQL cannot import, so the migration that creates the role is read. */
  it('are the names the migrations create', () => {
    const dir = 'packages/db/migrations';
    const backup = readdirSync(join(ROOT, dir)).filter((f) => /backup_role\.sql$/.test(f));
    expect(backup, 'migration 0042 (backup role) is gone or renamed').toHaveLength(1);
    const sql = read(join(dir, backup[0] as string));
    expect(sql).toContain(`CREATE ROLE ${roles.get('BACKUP_ROLE')} NOLOGIN`);
    // …and every other role the file grants to or from is one a constant
    // declares, which is how a rename that changed the constant and half the
    // SQL would show up.
    const names = new Set(roles.values());
    const unknown = [...sql.matchAll(/\bocmgr_\w+\b/g)]
      .map((m) => m[0])
      .filter((n) => !names.has(n));
    expect([...new Set(unknown)], `${backup[0]} names a role no constant declares`).toEqual([]);
  });
});
