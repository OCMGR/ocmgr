import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createApiKey, schema } from '@ocmgr/db';
import { mcpTenantId } from '@ocmgr/events';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLI_BIN } from '../../db/test/cli-build.js';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { fakeDeliveryServer } from '../../events/test/fake-server.js';

const exec = promisify(execFile);
describe.skipIf(databaseUrl() === null)('MCP subscription CLI review regressions', () => {
  let db: TestDatabase;
  let fake: Awaited<ReturnType<typeof fakeDeliveryServer>>;
  beforeAll(async () => {
    db = await freshDatabase();
    fake = await fakeDeliveryServer();
  });
  afterAll(async () => {
    await fake?.close();
    await db?.close();
  });
  it('performs a real dry run and attributes cancellation to the terminal actor', async () => {
    const ws = await seedWorkspace(db.system);
    const id = `sub_${'b'.repeat(64)}`;
    await db.db.tenant(ws, (tx) =>
      tx.insert(schema.mcpSubscriptions).values({
        id,
        principal: 'api:test',
        eventName: 'member.created',
        arguments: {},
        callbackHash: 'hash',
        expiresAt: new Date(Date.now() + 86400_000),
      }),
    );
    const env = {
      ...process.env,
      DATABASE_URL: db.url,
      OCMGR_WORKSPACE: ws,
      OUTPOST_URL: fake.url,
      OUTPOST_API_KEY: 'test-key',
    };
    for (const flags of [[], ['--all']]) {
      const listed = JSON.parse(
        (
          await exec(
            process.execPath,
            [CLI_BIN, 'events', 'subscriptions', 'list', '--json', ...flags],
            { env },
          )
        ).stdout,
      );
      expect(listed.subscriptions).toHaveLength(1);
      expect(listed.subscriptions[0]).toMatchObject({
        id,
        principal: 'api:test',
        expiresAt: expect.any(String),
        createdAt: expect.any(String),
      });
      for (const field of ['callbackHash', 'verificationHash', 'secret', 'url'])
        expect(JSON.stringify(listed)).not.toContain(field);
    }
    fake.calls.length = 0;
    const call = async (target: string, dry = false) =>
      JSON.parse(
        (
          await exec(
            process.execPath,
            [
              CLI_BIN,
              'events',
              'subscriptions',
              'cancel',
              target,
              '--json',
              ...(dry ? ['--dry-run'] : []),
            ],
            { env },
          )
        ).stdout,
      );
    expect(await call(id, true)).toMatchObject({ canceled: true });
    expect(await call(`sub_${'c'.repeat(64)}`, true)).toMatchObject({ canceled: false });
    expect(fake.calls).toHaveLength(0);
    expect(await call(id)).toMatchObject({ canceled: true });
    const rows = await db.db.tenant(ws, (tx) => tx.select().from(schema.auditEvents));
    expect(rows.find((r) => r.action === 'mcp.subscription_canceled')).toMatchObject({
      actorType: 'operator',
      actorId: expect.any(String),
    });
  }, 60_000);
  it('opens another principal attempt with the same destination used to list it', async () => {
    const ws = await seedWorkspace(db.system);
    const id = `sub_${'e'.repeat(64)}`;
    const principal = 'api:another-person';
    const tenant = mcpTenantId(ws, principal);
    await db.db.tenant(ws, (tx) =>
      tx.insert(schema.mcpSubscriptions).values({
        id,
        principal,
        eventName: 'member.created',
        arguments: {},
        callbackHash: 'hash',
        expiresAt: new Date(Date.now() + 86400_000),
      }),
    );
    fake.attempts.push({
      id: 'attempt_other',
      event_id: 'event_other',
      tenant_id: tenant,
      destination_id: id,
      status: 'success',
      time: new Date().toISOString(),
      code: '200',
      attempt_number: 1,
    });
    const env = {
      ...process.env,
      DATABASE_URL: db.url,
      OCMGR_WORKSPACE: ws,
      OUTPOST_URL: fake.url,
      OUTPOST_API_KEY: 'test-key',
    };
    const list = JSON.parse(
      (
        await exec(
          process.execPath,
          [CLI_BIN, 'events', 'attempts', '--destination', id, '--json'],
          { env },
        )
      ).stdout,
    );
    expect(list.attempts[0].id).toBe('attempt_other');
    const show = JSON.parse(
      (
        await exec(
          process.execPath,
          [CLI_BIN, 'events', 'attempt', 'show', 'attempt_other', '--destination', id, '--json'],
          { env },
        )
      ).stdout,
    );
    expect(show.destinationId).toBe(id);
  }, 60_000);
  it('does not fail committed API key revocation when Outpost cleanup fails', async () => {
    const ws = await seedWorkspace(db.system);
    const key = await db.db.tenant(ws, (tx) =>
      createApiKey(tx, { name: 'test', scopes: ['read'], createdBy: { type: 'user' } }),
    );
    await db.db.tenant(ws, (tx) =>
      tx.insert(schema.mcpSubscriptions).values({
        id: `sub_${'d'.repeat(64)}`,
        principal: `api:${key.id}`,
        eventName: 'member.created',
        arguments: {},
        callbackHash: 'hash',
        expiresAt: new Date(Date.now() + 86400_000),
      }),
    );
    fake.fail(503);
    try {
      const result = await exec(process.execPath, [CLI_BIN, 'apikey', 'revoke', key.id, '--json'], {
        env: {
          ...process.env,
          DATABASE_URL: db.url,
          OCMGR_WORKSPACE: ws,
          OUTPOST_URL: fake.url,
          OUTPOST_API_KEY: 'test-key',
        },
      });
      expect(JSON.parse(result.stdout)).toMatchObject({ revoked: true });
      expect(result.stderr).toContain('sweep will retry');
    } finally {
      fake.fail(0);
    }
  }, 60_000);
});
