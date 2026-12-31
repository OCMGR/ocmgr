/** `ocmgr match`, then `ocmgr profiles rebuild`: signups are credited afresh (ADR 0046). */
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { createTrackedLink, linkRuntime } from '@ocmgr/engine';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';

const BIN = join(import.meta.dirname, '..', 'dist', 'bin.js');
const LINKS = { OCMGR_LINKS: 'on', OCMGR_PUBLIC_URL: 'https://datum.example' };

describe.skipIf(databaseUrl() === null)('ocmgr profiles rebuild', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(() => t?.close());

  it('settles the credit for signups older than the sweep looks back', async () => {
    const ws = await seedWorkspace(t.system);
    const link = await createTrackedLink(
      t.db,
      ws,
      { target_url: 'https://forms.example/join', channel: 'newsletter' },
      { type: 'user', id: 'u1' },
      linkRuntime(t.db, LINKS),
    );
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      const { id } = await seedIdentity(tx, connectionId);
      await tx.execute(sql`with r as (insert into link_recipients (link_id, token_hash, identity_id, batch_id)
          values (${link.id}::uuid, ${'a'.repeat(64)}, ${id}::uuid, gen_random_uuid()) returning id)
        insert into link_clicks (link_id, via, recipient_id, identity_id, ua_class, clicked_at)
        select ${link.id}::uuid, 'link', r.id, ${id}::uuid, 'browser', now() - interval '30 days' from r`);
      await tx.execute(sql`insert into activity_events
          (connection_id, external_id, identity_id, type, occurred_at, created_at)
        values (${connectionId}::uuid, 'form-1', ${id}::uuid, 'form_submitted',
          now() - interval '30 days' + interval '1 hour', now() - interval '29 days')`);
    });
    const run = (...args: string[]) =>
      execFileSync(process.execPath, [BIN, 'profiles', 'rebuild', '--json', ...args], {
        encoding: 'utf8',
        env: { ...process.env, ...LINKS, DATABASE_URL: t.url, OCMGR_WORKSPACE: ws },
      });
    const credited = async () =>
      (
        await t.superuser.query(
          'select link_id, basis from conversion_attributions where workspace_id = $1',
          [ws],
        )
      ).rows;
    run('--dry-run');
    expect(await credited()).toEqual([]);
    run();
    expect(await credited()).toEqual([{ link_id: link.id, basis: 'member_time' }]);
  });
});
