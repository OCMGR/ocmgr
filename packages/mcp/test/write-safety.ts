import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { expect, vi } from 'vitest';
import { enterpriseClientAccess } from '../../auth/src/enterprise-clients.js';
import { trustedIssuerAccess } from '../../auth/src/trusted-issuers.js';
import type { AuthHarness } from '../../auth/test/harness.js';
import type { TestDatabase } from '../../db/test/harness.js';
import { toolList } from '../src/tool-list.js';
import { TOOLS } from '../src/tools/index.js';
import { type Ids, sweep, sweepTools } from './tool-sweep-fixture.js';

export const schemas = new Map(
  toolList(undefined, 'full').tools.map((t) => [t.name, t.inputSchema]),
);
export const flags = ['dry_run', 'dryRun'] as const;
export function previewFlags(name: string) {
  const schema = schemas.get(name);
  if (!schema) throw new Error(name);
  const has = (node: Record<string, unknown>, key: string): boolean =>
    (!!node.properties && Object.hasOwn(node.properties, key)) ||
    ['anyOf', 'oneOf', 'allOf'].some(
      (op) => Array.isArray(node[op]) && node[op].some((branch) => has(branch, key)),
    );
  return flags.filter((key) => has(schema, key));
}

export const sweptTools = TOOLS.filter((tool) => tool.write || previewFlags(tool.name).length > 0);

export function writeInputs(ids: Ids) {
  const inputs = sweep(ids);
  for (const { name } of sweptTools) {
    const entry = inputs[name];
    if (!entry || 'skip' in entry) throw new Error(`Missing sweep input for ${name}`);
    for (const flag of flags) delete entry[flag];
  }
  Object.assign(inputs, {
    delete_tag: { tag: 'sweep-tag' },
    delete_note: { note_id: ids.note },
    update_note: { ...inputs.update_note, note_id: ids.note },
    send_to_sink: { ...inputs.send_to_sink, confirm: true },
    run_backfill: { id: ids.connection },
    github_redeliver_failed: { ...inputs.github_redeliver_failed, id: ids.connection },
  });
  return inputs as Record<string, Record<string, unknown>>;
}

export async function accessFixture(h: AuthHarness) {
  const { t, auth } = h;
  const authWs = await h.workspace('Sweep access');
  const access = sweepTools(t, '').context(authWs, false);
  const options = { workspaceId: authWs, operator: true };
  // Issuer previews legitimately read public discovery and signing keys. Only fixture GETs are served.
  const jwk = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({
    format: 'jwk',
  });
  const discovery = {
    fetch: vi.fn<typeof fetch>(async (url, init) => {
      expect(init?.method ?? 'GET').toBe('GET');
      return Response.json(
        String(url).endsWith('/jwks')
          ? { keys: [jwk] }
          : { issuer: new URL(String(url)).origin, jwks_uri: 'https://keys.example.com/jwks' },
      );
    }),
  };
  access.enterpriseClientAccess = (dryRun) =>
    enterpriseClientAccess(auth, t.db, { ...options, dryRun }, discovery);
  access.trustedIssuerAccess = (dryRun) =>
    trustedIssuerAccess(auth, t.db, { ...options, dryRun }, discovery);
  const { client } = await access.enterpriseClientAccess(false).add({
    name: 'Existing',
    authMethod: 'client_secret_basic',
    allowedGrants: ['jwt_bearer'],
    enabled: true,
  });
  const issuer = await access
    .trustedIssuerAccess(false)
    .add({ issuer: 'https://existing.example.com', allowedGrants: ['jwt_bearer'], enabled: true });
  // Reconnect requires the grant owner's session, even for an operator.
  const userId = randomUUID();
  const email = `owner-${userId}@sweep.test`;
  await auth.db.insert(schema.authUser).values({ id: userId, name: 'Owner', email });
  await h.joinWorkspace(email, authWs);
  const grantId = randomUUID();
  await auth.db.insert(schema.authEnterpriseGrant).values({
    id: grantId,
    organizationId: authWs,
    issuerId: issuer.id,
    issuer: issuer.issuer,
    subject: 'owner',
    userId,
    clientId: client.clientId,
    scopes: ['read'],
    disconnectedAt: new Date(),
    disconnectedBy: userId,
  });
  return {
    access,
    client,
    issuer,
    userId,
    grant: { client_id: client.clientId, grant_id: grantId },
  };
}

const excluded: Record<string, string> = {};

// Include auth, audit and queue tables too. A tenant read would miss cross-workspace writes.
export async function watchTables({ superuser }: TestDatabase) {
  const { rows } = await superuser.query<{ name: string }>(`
    select format('%I.%I', n.nspname, c.relname) as name
    from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace
    where c.relkind='r' and n.nspname !~ '^pg_' and n.nspname <> 'information_schema'
    order by 1`);
  const names = rows.map((r) => r.name);
  for (const [name, reason] of Object.entries(excluded)) {
    expect(reason.trim()).not.toBe('');
    expect(names).toContain(name);
  }
  const tables = names.filter((name) => !(name in excluded));
  expect(tables).toContain('public.members');
  // One round trip per comparison. Sort hashes, not rows (some include json).
  const text = `${tables
    .map(
      (name, index) => `select ${index} as position, count(*) || ':' ||
    coalesce(md5(string_agg(h, '' order by h)), '') as digest
    from (select md5(r::text) h from only ${name} r) hashes`,
    )
    .join(' union all ')} order by 1`;
  const snapshot = async () =>
    (await superuser.query<{ digest: string }>({ name: 'write-sweep', text })).rows;
  let before = await snapshot();
  return async () => {
    const after = await snapshot();
    const changed = tables.filter((_, i) => before[i]?.digest !== after[i]?.digest);
    before = after;
    return changed;
  };
}
