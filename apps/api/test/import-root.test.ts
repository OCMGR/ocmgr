import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schema } from '@ocmgr/db';
import { configurePresence, PathOutsideImportRootError } from '@ocmgr/engine';
import { directContext, TOOLS_BY_NAME } from '@ocmgr/mcp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedConnection, seedIdentity } from '../../../packages/db/test/harness.js';
import { toApiError } from '../src/errors.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

it('maps an outside import path to HTTP 400 without leaking the target', () => {
  const error = toApiError(new PathOutsideImportRootError('/data/imports'));
  expect(error.status).toBe(400);
  expect(error.body.error.message).toBe(
    'path must name a file or folder inside the import directory (/data/imports), not the directory itself or anything outside it',
  );
});

describe.skipIf(databaseUrl() === null)('remote import root', () => {
  let h: ApiHarness;
  let dir: string;
  let importRoot: string;
  let workspaceRoot: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'api-import-'));
    importRoot = join(dir, 'imports');
    await mkdir(importRoot);
    h = await apiHarness({ importRoot });
    workspaceRoot = join(importRoot, h.workspaceId);
    await mkdir(workspaceRoot);
  });
  afterAll(async () => {
    await h?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });
  it('returns 400 for outside paths, accepts inside paths, and checks updates', async () => {
    const create = (path: string) =>
      h.request('/v1/connections', {
        method: 'POST',
        token: h.adminToken,
        body: JSON.stringify({ kind: 'csv', config: { path } }),
      });
    const denied = await create('/etc/passwd');
    expect(denied.status).toBe(400);
    expect(await denied.json()).toMatchObject({
      error: {
        code: 'USAGE',
        message: `path must name a file or folder inside the import directory (${workspaceRoot}), not the directory itself or anything outside it`,
      },
    });
    const siblingRoot = join(importRoot, 'other-workspace');
    await mkdir(siblingRoot);
    for (const outside of [join(importRoot, 'contacts.csv'), join(siblingRoot, 'contacts.csv')]) {
      await writeFile(outside, 'Email\nada@example.test\n');
      expect((await create(outside)).status).toBe(400);
    }
    const path = join(workspaceRoot, 'contacts.csv');
    await writeFile(path, 'Email\nada@example.test\n');
    const accepted = await create(path);
    expect(accepted.status).toBe(201);
    const { id } = (await accepted.json()) as { id: string };
    const update = await h.request(`/v1/connections/${id}`, {
      method: 'PATCH',
      token: h.adminToken,
      body: JSON.stringify({ config: { catalogueDir: dir } }),
    });
    expect(update.status).toBe(400);
  });
  it('previews CSV backfill over REST and MCP without retaining imports', async () => {
    const path = join(workspaceRoot, 'preview.csv');
    await writeFile(path, 'Email\npreview@example.test\n');
    const created = await h.request('/v1/connections', {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({ kind: 'csv', config: { path } }),
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    const snapshot = () =>
      h.t.db.tenant(h.workspaceId, async (tx) => ({
        identities: await tx.select().from(schema.identities),
        runs: await tx.select().from(schema.ingestRuns),
        connections: await tx.select().from(schema.connections),
      }));
    const before = await snapshot();
    const response = await h.request(`/v1/connections/${id}/backfill`, {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({ dryRun: true, pages: 1 }),
    });
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      status: 'dry_run',
      report: { dryRun: true, identitiesCreated: 1 },
    });
    expect(await snapshot()).toEqual(before);
    const tool = TOOLS_BY_NAME.get('run_backfill');
    if (!tool) throw new Error('Missing backfill tool');
    const ctx = directContext({
      db: h.t.db,
      workspaceId: h.workspaceId,
      adminEnabled: true,
      writeEnabled: true,
      importRoot,
    });
    expect(await tool.handler(ctx, { id, dryRun: true, pages: 1 })).toMatchObject({
      status: 'dry_run',
      report: { identitiesCreated: 1 },
    });
    expect(await snapshot()).toEqual(before);
  });
  it('checks locally created configs at remote verify and discovery, while local verification still works', async () => {
    const ctx = directContext({
      db: h.t.db,
      workspaceId: h.workspaceId,
      adminEnabled: true,
      writeEnabled: true,
    });
    const path = join(importRoot, 'local.csv');
    await writeFile(path, 'Email\nada@example.test\n');
    const create = TOOLS_BY_NAME.get('create_connection');
    const verify = TOOLS_BY_NAME.get('verify_connection');
    if (!create || !verify) throw new Error('Missing connection tools');
    const { id } = (await create.handler(ctx, { kind: 'csv', config: { path } })) as { id: string };
    expect(await verify.handler(ctx, { id })).toMatchObject({ ok: true });
    for (const [suffix, method] of [
      ['verify', 'POST'],
      ['discover', 'GET'],
    ] as const) {
      const response = await h.request(`/v1/connections/${id}/${suffix}`, {
        method,
        token: h.adminToken,
        ...(method === 'POST' ? { body: '{}' } : {}),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        ok: false,
        message: `path must name a file or folder inside the import directory (${workspaceRoot}), not the directory itself or anything outside it`,
      });
    }
  });
  it('reads a Slack analytics export only from inside the import directory', async () => {
    // A served import names a file already under OCMGR_IMPORT_DIR/<workspaceId>, as a
    // CSV connection's path must.
    const connectionId = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const id = await seedConnection(tx, 'slack');
      await seedIdentity(tx, id, { externalId: 'U0ADA' });
      await configurePresence(tx, { connectionId: id, enabled: true });
      return id;
    });
    const csv =
      'User ID,Days active,Last active (UTC),Email\nU0ADA,2,2026-09-24,ada@private.test\n';
    const outside = join(importRoot, 'members.csv');
    const inside = join(workspaceRoot, 'members.csv');
    const siblingRoot = join(importRoot, 'other-workspace');
    await mkdir(siblingRoot, { recursive: true });
    const sibling = join(siblingRoot, 'members.csv');
    await writeFile(outside, csv);
    await writeFile(inside, csv);
    await writeFile(sibling, csv);
    const post = (file: string) =>
      h.request('/v1/presence/slack-analytics', {
        method: 'POST',
        token: h.adminToken,
        body: JSON.stringify({ connectionId, file, from: '2026-09-21', to: '2026-09-27' }),
      });
    for (const file of [
      outside,
      sibling,
      join(workspaceRoot, '..', 'members.csv'),
      '/etc/passwd',
    ]) {
      const denied = await post(file);
      expect(denied.status).toBe(400);
      expect(await denied.json()).toMatchObject({
        error: {
          code: 'USAGE',
          message:
            'This hosted connection cannot upload a Slack analytics CSV. Ask the instance operator to stage the export in the workspace import directory (OCMGR_IMPORT_DIR/<workspaceId>) and supply its server path. A CSV member source does not import Slack analytics.',
        },
      });
    }
    const accepted = await post(inside);
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ basis: 'last_seen', changed: 1, unknown: 0 });
  });
});
