import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { schema } from '@ocmgr/db';
import {
  eventsDeliverySince,
  markBeforeDeliveryUnpublished,
  recordEvent,
  recordEventsDeliverySince,
} from '@ocmgr/events';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { CLI_BIN } from '../../db/test/cli-build.js';
import { databaseUrl, freshDatabase, seedWorkspace } from '../../db/test/harness.js';
import { fakeDeliveryServer } from '../../events/test/fake-server.js';

const exec = promisify(execFile);
let dir: string;
let fake: Awaited<ReturnType<typeof fakeDeliveryServer>>;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'events-cli-'));
  fake = await fakeDeliveryServer();
});
afterAll(async () => {
  await fake?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});
const env = () => ({
  ...process.env,
  DATABASE_URL: 'postgres://unused:unused@127.0.0.1:1/unused',
  OCMGR_WORKSPACE: '11111111-1111-4111-8111-111111111111',
  OUTPOST_URL: fake.url,
  OUTPOST_API_KEY: 'test-key',
});
it.skipIf(databaseUrl() === null)(
  'destination previews validate real requests without saving or sending credentials',
  async () => {
    const t = await freshDatabase();
    try {
      const ws = await seedWorkspace(t.system);
      const live = {
        ...env(),
        DATABASE_URL: t.url,
        OCMGR_WORKSPACE: ws,
        OCMGR_EGRESS_PRIVATE: 'allow',
      };
      const { createOutpostClient } = await import('@ocmgr/events');
      const remote = createOutpostClient({ url: fake.url, apiKey: 'test-key' });
      const input = {
        type: 'webhook' as const,
        topics: '*' as const,
        config: {
          url: 'https://example.com/hook',
          custom_headers: '{"Authorization":"SECRET-MARKER"}',
        },
      };
      const created = await remote.createDestination(ws, input);
      const create = join(dir, 'create.json');
      const patch = join(dir, 'patch.json');
      await writeFile(create, JSON.stringify(input), { mode: 0o600 });
      const headers = JSON.stringify({ 'x-api-key': 'SECRET-MARKER' });
      await writeFile(patch, JSON.stringify({ config: { custom_headers: headers } }), {
        mode: 0o600,
      });
      const callsBefore = fake.calls.length;
      for (const args of [
        ['destination', 'create', '--file', create],
        ['destination', 'update', created.destination.id, '--file', patch],
        ...['delete', 'enable', 'disable', 'rotate-secret'].map((action) => [
          'destination',
          action,
          created.destination.id,
        ]),
        ['portal'],
      ]) {
        const result = await exec(
          process.execPath,
          [CLI_BIN, 'events', ...args, '--dry-run', '--json'],
          { env: live },
        );
        expect(JSON.parse(result.stdout).dryRun).toBe(true);
        expect(result.stdout + result.stderr).not.toContain('SECRET-MARKER');
      }
      expect(fake.calls.slice(callsBefore).every((call) => call.method === 'GET')).toBe(true);
      expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.auditEvents))).toEqual([]);
      for (const dry of [[], ['--dry-run']]) {
        for (const [args, environment, code] of [
          [['destination', 'create', '--file', create], { ...live, OUTPOST_URL: '' }, 'CONFIG'],
          [['retry', crypto.randomUUID(), '--destination', 'missing'], live, 'NOT_FOUND'],
        ] as const) {
          const error = await exec(
            process.execPath,
            [CLI_BIN, 'events', ...args, ...dry, '--json'],
            { env: environment },
          ).catch((e) => e);
          expect(JSON.parse(error.stderr).error.code).toBe(code);
        }
      }
      const routine = join(dir, 'routine.json');
      await writeFile(
        routine,
        JSON.stringify({
          type: 'claude_routine',
          topics: '*',
          config: { url: 'https://example.com/fire' },
          credentials: { token: 'SECRET-MARKER' },
        }),
      );
      for (const dry of [[], ['--dry-run']]) {
        const error = await exec(
          process.execPath,
          [CLI_BIN, 'events', 'destination', 'create', '--file', routine, ...dry, '--json'],
          { env: live },
        ).catch((e) => e);
        expect(JSON.parse(error.stderr).error).toMatchObject({
          code: 'USAGE',
          message: expect.stringContaining('Fire URL'),
        });
        expect(error.stderr).not.toContain('SECRET-MARKER');
      }
      const validRoutine = {
        type: 'claude_routine',
        topics: '*',
        config: { url: 'https://api.anthropic.com/v1/claude_code/routines/trig_test/fire' },
        credentials: { token: 'SECRET-MARKER' },
      };
      await writeFile(routine, JSON.stringify(validRoutine));
      const routineEnv = {
        ...live,
        OCMGR_MASTER_KEYS: `test:${Buffer.alloc(32, 7).toString('base64')}`,
      };
      const preview = await exec(
        process.execPath,
        [CLI_BIN, 'events', 'destination', 'create', '--file', routine, '--dry-run', '--json'],
        { env: routineEnv },
      );
      expect(JSON.parse(preview.stdout).dryRun).toBe(true);
      expect(preview.stdout).not.toContain('SECRET-MARKER');
      expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.routineDestinations))).toEqual(
        [],
      );
      expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.auditEvents))).toEqual([]);
    } finally {
      await t.close();
    }
  },
);
it.skipIf(databaseUrl() === null)(
  'maps a service 4xx to CONNECTOR and exit 5 without echoing its body',
  {
    timeout: 15_000,
  },
  async () => {
    const t = await freshDatabase();
    const ws = await seedWorkspace(t.system);
    fake.fail(400);
    try {
      await exec(process.execPath, [CLI_BIN, 'events', 'destinations', '--json'], {
        env: { ...env(), DATABASE_URL: t.url, OCMGR_WORKSPACE: ws },
      });
      throw new Error('Expected CLI failure');
    } catch (error) {
      const result = error as { code: number; stderr: string };
      expect(result.code).toBe(5);
      expect(JSON.parse(result.stderr).error.code).toBe('CONNECTOR');
      expect(result.stderr).not.toMatch(/Outpost|SECRET-MARKER/);
    } finally {
      fake.fail(0);
      await t.close();
    }
  },
);
/*
 * `auditedEventsClient` is covered over REST (which is the MCP handler at a
 * second address), but the CLI reaches it through `mutateDestination` —
 * a second pool, a tenant pre-flight and a CLI actor that no other suite
 * executes, because every other destination command in this file is a
 * `--dry-run` against an unreachable `DATABASE_URL`. Those dry runs cannot
 * detect a mutation that writes no audit row or throws before calling the
 * delivery service.
 */
it.skipIf(databaseUrl() === null)(
  'records one audit row per real CLI mutation, with identifiers and no credential',
  { timeout: 120_000 },
  async () => {
    const t = await freshDatabase();
    try {
      const ws = await seedWorkspace(t.system);
      const live = {
        ...process.env,
        DATABASE_URL: t.url,
        OCMGR_WORKSPACE: ws,
        OUTPOST_URL: fake.url,
        OUTPOST_API_KEY: 'test-key',
        // Denying private destinations, the default, would make this test depend on DNS.
        OCMGR_EGRESS_PRIVATE: 'allow',
        OCMGR_HOSTED: '0',
        OCMGR_BILLING: 'off',
      };
      const run = async <T>(args: string[]): Promise<T> =>
        JSON.parse(
          (await exec(process.execPath, [CLI_BIN, 'events', ...args, '--json'], { env: live }))
            .stdout,
        ) as T;
      const file = join(dir, 'audit-create.json');
      await writeFile(
        file,
        JSON.stringify({
          type: 'webhook',
          topics: '*',
          config: {
            url: 'https://example.com/hook',
            custom_headers: '{"Authorization":"SECRET-MARKER"}',
          },
        }),
        { mode: 0o600 },
      );
      const created = await run<{ destination: { id: string }; signingSecret?: string }>([
        'destination',
        'create',
        '--file',
        file,
      ]);
      const id = created.destination.id;
      expect(id).toBeTruthy();
      const rotated = await run<{ signingSecret: string }>(['destination', 'rotate-secret', id]);
      await run(['destination', 'disable', id]);
      expect(await run(['portal'])).toMatchObject({ url: 'https://portal.test/signed' });
      const rows = await t.db.tenant(ws, (tx) => tx.select().from(schema.auditEvents));
      expect(rows.map((r) => r.action).sort()).toEqual(
        [
          'destination.created',
          'destination.secret_rotated',
          'destination.disabled',
          'destination.portal_created',
        ].sort(),
      );
      for (const row of rows) {
        expect(row.actorType).toBe('operator');
        expect(row.actorId).toEqual(expect.any(String));
        expect(row.before).toBeNull();
        expect(row.after).toBeNull();
        expect(
          Object.keys(row.subjects as Record<string, unknown>).every((key) =>
            ['destinationId', 'eventId'].includes(key),
          ),
        ).toBe(true);
      }
      const serialised = JSON.stringify(rows);
      for (const secret of [
        'SECRET-MARKER',
        rotated.signingSecret,
        ...(created.signingSecret === undefined ? [] : [created.signingSecret]),
      ])
        expect(serialised).not.toContain(secret);
    } finally {
      await t.close();
    }
  },
);

it.skipIf(databaseUrl() === null)(
  'publishes opted-in history through --since and counts a dry run without delivery',
  async () => {
    const t = await freshDatabase();
    try {
      const ws = await seedWorkspace(t.system);
      const since = '2026-09-13T00:00:00Z';
      const event = await t.db.tenant(ws, (tx) =>
        recordEvent(tx, {
          topic: 'member.merged',
          occurredAt: new Date(since),
          data: {
            member_id: crypto.randomUUID(),
            merged_member_ids: [crypto.randomUUID()],
            method: 'review',
          },
        }),
      );
      // Recorded on the 13th by a workspace that existed then; delivery
      // switched on on the 26th. The boundary compares when rows were recorded.
      await t.superuser.query('update workspaces set created_at = $2 where id = $1', [
        ws,
        '2026-09-01T00:00:00Z',
      ]);
      await t.superuser.query('update outbound_events set created_at = $2 where id = $1', [
        event.id,
        since,
      ]);
      await t.superuser.query('update outbound_publications set created_at = $2 where id = $1', [
        event.id,
        since,
      ]);
      await t.db.tenant(ws, async (tx) => {
        await recordEventsDeliverySince(tx, new Date('2026-09-26T00:00:00Z'));
        await markBeforeDeliveryUnpublished(tx);
      });
      const live = { ...env(), DATABASE_URL: t.url, OCMGR_WORKSPACE: ws };
      const command = async (args: string[]) =>
        JSON.parse(
          (await exec(process.execPath, [CLI_BIN, 'events', ...args, '--json'], { env: live }))
            .stdout,
        );
      const before = fake.calls.length;
      // Publication history alone is not a receipt. Listing is local, even with a live client.
      expect(await command(['outbox', '--event', event.id, '--limit', '1'])).toMatchObject({
        deliveries: [],
      });
      expect(fake.calls).toHaveLength(before);
      expect(await command(['publish', '--since', since, '--dry-run'])).toMatchObject({
        matched: 1,
        unpublished: 1,
        touched: 0,
        dryRun: true,
      });
      expect(fake.calls).toHaveLength(before);
      // Nothing to retry at the delivery service: refused, naming the replay.
      const retry = await exec(
        process.execPath,
        [CLI_BIN, 'events', 'retry', event.id, '--destination', 'des_1', '--json'],
        { env: live },
      ).catch((err: { code: number; stderr: string }) => err);
      expect(retry).toMatchObject({ code: 2 });
      expect(JSON.parse((retry as { stderr: string }).stderr)).toMatchObject({
        error: { code: 'USAGE', hint: expect.stringContaining(`ocmgr events publish --since`) },
      });
      expect(fake.calls).toHaveLength(before);
      expect(await command(['list', '--status', 'unpublished'])).toMatchObject({
        eventsDeliverySince: '2026-09-26T00:00:00.000Z',
        events: [{ status: 'unpublished' }],
      });
      expect(await command(['publish', '--since', since])).toMatchObject({
        published: 1,
        touched: 1,
        unpublished: 1,
      });
      expect(await command(['list', '--status', 'unpublished'])).toMatchObject({ events: [] });
    } finally {
      await t.close();
    }
  },
);
it.skipIf(databaseUrl() === null)(
  'recovers a later workspace before its first sweep using instance availability',
  async () => {
    const t = await freshDatabase();
    try {
      const earlier = await seedWorkspace(t.system);
      const available = new Date('2020-01-01T00:00:00Z');
      await t.superuser.query('update workspaces set created_at = $2 where id = $1', [
        earlier,
        available,
      ]);
      await t.db.tenant(earlier, (tx) => recordEventsDeliverySince(tx, available));
      const ws = await seedWorkspace(t.system);
      const event = await t.db.tenant(ws, (tx) =>
        recordEvent(tx, {
          topic: 'member.merged',
          occurredAt: new Date('2019-01-01T00:00:00Z'),
          data: {
            member_id: crypto.randomUUID(),
            merged_member_ids: [crypto.randomUUID()],
            method: 'review',
          },
        }),
      );
      const command = async (args: string[]) =>
        JSON.parse(
          (
            await exec(process.execPath, [CLI_BIN, 'events', ...args, '--json'], {
              env: { ...env(), DATABASE_URL: t.url, OCMGR_WORKSPACE: ws },
            })
          ).stdout,
        );
      const before = fake.calls.length;
      expect(await command(['publish', '--id', event.id, '--dry-run'])).toMatchObject({
        matched: 1,
        published: 0,
        dryRun: true,
      });
      expect(fake.calls).toHaveLength(before);
      expect(await t.db.tenant(ws, eventsDeliverySince)).toBeNull();
      expect(await command(['publish', '--id', event.id])).toMatchObject({
        published: 1,
        unpublished: 0,
      });
      const { rows } = await t.superuser.query<{ created_at: Date }>(
        'select created_at from workspaces where id = $1',
        [ws],
      );
      expect(await t.db.tenant(ws, eventsDeliverySince)).toEqual(rows[0]?.created_at);
    } finally {
      await t.close();
    }
  },
);
it('offers queue destination types under deny only when OCMGR_QUEUE_DESTINATIONS=allow', {
  timeout: 30_000,
}, async () => {
  for (const [value, allowed] of [
    ['allow', true],
    ['deny', false],
    [undefined, false],
  ] as const) {
    const base: NodeJS.ProcessEnv = { ...env() };
    delete base.OCMGR_QUEUE_DESTINATIONS;
    const result = await exec(
      process.execPath,
      [CLI_BIN, 'events', 'destination', 'types', '--json'],
      {
        env: {
          ...base,
          OCMGR_EGRESS_PRIVATE: 'deny',
          ...(value === undefined ? {} : { OCMGR_QUEUE_DESTINATIONS: value }),
        },
      },
    );
    const out = JSON.parse(result.stdout) as { types: { type: string }[]; webhooksOnly: boolean };
    expect(out.webhooksOnly, String(value)).toBe(!allowed);
    expect(out.types.map((t) => t.type).includes('aws_sqs'), String(value)).toBe(allowed);
    // RabbitMQ tunnels through the egress proxy, so it is offered either way.
    expect(out.types.map((t) => t.type).includes('rabbitmq'), String(value)).toBe(true);
  }
});

it.skipIf(databaseUrl() === null)(
  'reads routine credentials from stdin without exposing them in a dry run',
  async () => {
    const t = await freshDatabase();
    try {
      const ws = await seedWorkspace(t.system);
      // Dry runs perform the real database and vault checks, then roll back.
      const live = {
        ...env(),
        DATABASE_URL: t.url,
        OCMGR_WORKSPACE: ws,
        OCMGR_MASTER_KEYS: `test:${Buffer.alloc(32, 7).toString('base64')}`,
      };
      const result = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
        const child = execFile(
          process.execPath,
          [
            CLI_BIN,
            'events',
            'destination',
            'create',
            '--type',
            'claude_routine',
            '--url',
            'https://api.anthropic.com/v1/claude_code/routines/trig_TEST/fire',
            '--token-stdin',
            '--topics',
            'member.created',
            '--dry-run',
            '--json',
          ],
          { env: live },
          (error, stdout, stderr) => (error ? reject(error) : resolve({ stdout, stderr })),
        );
        child.stdin?.end('TEST-ROUTINE-TOKEN\n');
      });
      expect(result.stdout + result.stderr).not.toContain('TEST-ROUTINE-TOKEN');
      expect(JSON.parse(result.stdout)).toMatchObject({
        dryRun: true,
        request: { type: 'claude_routine', credentials: '[REDACTED]' },
      });
      expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.routineDestinations))).toEqual(
        [],
      );
      expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.auditEvents))).toEqual([]);
    } finally {
      await t.close();
    }
  },
);

it.skipIf(databaseUrl() === null)(
  'manages routine destinations and queued tests without Outpost',
  { timeout: 120_000 },
  async () => {
    const t = await freshDatabase();
    try {
      const ws = await seedWorkspace(t.system);
      const live = {
        ...process.env,
        DATABASE_URL: t.url,
        OCMGR_WORKSPACE: ws,
        OUTPOST_URL: '',
        OUTPOST_API_KEY: '',
        OCMGR_MASTER_KEYS: `test:${Buffer.alloc(32, 7).toString('base64')}`,
      };
      const command = async (args: string[]) =>
        JSON.parse(
          (await exec(process.execPath, [CLI_BIN, 'events', ...args, '--json'], { env: live }))
            .stdout,
        );
      const file = join(dir, 'routine.json');
      await writeFile(
        file,
        JSON.stringify({
          type: 'claude_routine',
          topics: [],
          config: { url: 'https://api.anthropic.com/v1/claude_code/routines/trig_TEST/fire' },
          credentials: { token: 'PRIVATE-ROUTINE-TOKEN' },
        }),
        { mode: 0o600 },
      );
      const created = await command(['destination', 'create', '--file', file]);
      const id = created.destination.id;
      expect(created.destination.topics).toEqual([]);
      const patch = join(dir, 'send-only-routine-patch.json');
      for (const topics of [['member.created'], []]) {
        await writeFile(patch, JSON.stringify({ topics }), { mode: 0o600 });
        expect(await command(['destination', 'update', id, '--file', patch])).toMatchObject({
          id,
          topics,
        });
      }
      const result = await command(['destination', 'test', id]);
      const history = await command(['attempts', '--destination', id]);
      expect(history.attempts[0]).toMatchObject({
        eventId: result.eventId,
        deliveryStatus: 'pending',
      });
      for (const args of [[], ['--event', result.eventId], ['--status', 'failed']]) {
        if (args[0] === '--status') {
          await t.db.tenant(ws, (tx) =>
            tx.update(schema.routineDeliveries).set({ status: 'failed', errorCode: 'http_401' }),
          );
        }
        const general = await command(['attempts', ...args]);
        expect(general.attempts).toEqual([expect.objectContaining({ eventId: result.eventId })]);
      }
      expect(await command(['destination', 'show', id])).toMatchObject({
        id,
        type: 'claude_routine',
      });
      const listed = await command(['destinations']);
      expect(listed).toMatchObject({ configured: false, destinations: [{ id }] });
      expect(JSON.stringify([created, history, listed])).not.toContain('PRIVATE-ROUTINE-TOKEN');
      await command(['destination', 'disable', id]);
      expect(await command(['destination', 'show', id])).toMatchObject({
        disabledAt: expect.any(String),
      });
    } finally {
      await t.close();
    }
  },
);
