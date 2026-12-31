/**
 * Guard known source spellings for supported membership endings.
 *
 * `endWorkspaceMembership` (`packages/db/src/workspace-access.ts`) deletes the
 * `auth_member` row and, in the same transaction, revokes the API keys that
 * person issued in that workspace (ocmgr-internal #41). A second writer that
 * deleted the row itself would leave an admin key working for somebody who no
 * longer belongs — so the deleters are *discovered* here, and the only one
 * allowed is the helper. Better Auth's own remove-member and leave reach the
 * table through its adapter, whose wrapped `delete` in `packages/auth/src/scim.ts`
 * is checked to hand member deletions to the helper. This lexical check is not
 * a SQL/TypeScript parser: aliases, dynamic queries, migrations and FK cascades
 * still require review. Bulk adapter removal and account/organisation deletion
 * are disabled separately so those paths cannot silently skip revocation.
 */
import { type Dirent, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ROOT, read } from './workspace.js';

const HELPER = 'packages/db/src/workspace-access.ts';

function sources(dir: string): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(join(ROOT, dir), { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((e) =>
    e.name === 'node_modules' || e.name === 'dist' || e.name === 'test'
      ? []
      : e.isDirectory()
        ? sources(`${dir}/${e.name}`)
        : /\.(ts|tsx|mjs)$/.test(e.name) && !e.name.endsWith('.d.ts')
          ? [`${dir}/${e.name}`]
          : [],
  );
}

const strip = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

/** Known Drizzle table names and raw SQL spellings. */
const DELETES =
  /\.delete\s*\(\s*(?:schema\.authMember|authMember|authSchema\.member|t\.member)\s*\)|\bdelete\s+from\s+(?:\$\{\s*(?:schema\.)?authMember\s*\}|(?:(?:"public"|public)\.)?"?auth_member\b"?)/i;

describe('every membership ending revokes the person’s API keys', () => {
  it('recognises known spellings of a delete from auth_member', () => {
    for (const spelling of [
      'await tx.delete(schema.authMember).where(x)',
      'tx.delete(t.member).where(x)',
      'db.delete(authSchema.member)',
      'delete from auth_member where id = $1',
      'DELETE FROM public."auth_member" WHERE id = $1',
      'DELETE FROM "public"."auth_member" WHERE id = $1',
      'tx.delete (authMember)',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the source text being matched
      'sql`delete from ${schema.authMember} where id = ${id}`',
    ])
      expect(DELETES.test(spelling), spelling).toBe(true);
    expect(DELETES.test('select id from auth_member')).toBe(false);
  });

  it('finds no deleter but the helper', () => {
    const found = ['packages', 'apps']
      .flatMap(sources)
      .filter((path) => !path.includes('/scripts/'))
      .filter((path) => DELETES.test(strip(read(path))))
      .sort();
    expect(found).toEqual([HELPER]);
  });

  it('the helper revokes the issuer’s keys and audits each', () => {
    const source = read(HELPER);
    for (const needle of [
      'export async function endWorkspaceMembership',
      'eq(schema.apiKeys.createdByUserId, input.userId)',
      "action: 'api_key.revoked'",
      'await endWorkspaceAgentGrants(tx, input)',
    ])
      expect(source).toContain(needle);
  });

  it('Better Auth’s member deletions go through the helper', () => {
    const scim = strip(read('packages/auth/src/scim.ts'));
    const wrapped = scim.split('wrapped.delete =')[1]?.split('wrapped.create =')[0] ?? '';
    expect(wrapped).toContain("args.model === 'member'");
    expect(wrapped).toContain('endWorkspaceMembership(');
    const bulk =
      scim.split('wrapped.deleteMany =')[1]?.split("if ('transaction' in base)")[0] ?? '';
    expect(bulk).toContain("args.model === 'member'");
    expect(bulk).toContain("throw new APIError('BAD_REQUEST'");
    const config = read('packages/auth/src/config.ts');
    expect(config).toContain('disableOrganizationDeletion: true');
    expect(config).toContain('user: { deleteUser: { enabled: false } }');
  });
});
