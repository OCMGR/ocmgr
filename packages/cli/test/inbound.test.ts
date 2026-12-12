import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { schema } from '@ocmgr/db';
import { setCredentials } from '@ocmgr/engine';
import { inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CLI_BIN } from '../../db/test/cli-build.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';

const execute = promisify(execFile);
describe.skipIf(databaseUrl() === null)('inbound CLI lifecycle', () => {
  let t: TestDatabase, workspace: string, dir: string;
  const key = `inbound-cli:${randomBytes(32).toString('base64')}`;
  beforeAll(async () => {
    t = await freshDatabase();
    workspace = await seedWorkspace(t.system);
    dir = await mkdtemp(join(tmpdir(), 'ocmgr-inbound-'));
  });
  afterAll(async () => {
    await t?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });
  async function cli<T>(args: string[]): Promise<T> {
    const { stdout } = await execute(process.execPath, [CLI_BIN, ...args, '--json'], {
      env: {
        ...process.env,
        DATABASE_URL: t.url,
        OCMGR_WORKSPACE: workspace,
        OCMGR_MASTER_KEYS: key,
        OCMGR_HOOKDECK_API_KEY: '',
      },
      timeout: 90000,
    });
    return JSON.parse(stdout) as T;
  }
  it('defaults empty generic config, names missing credentials, and hides secret URLs', async () => {
    const source = await cli<{ id: string; missingCredentials: string[] }>([
      'connection',
      'create',
      '--kind',
      'generic',
    ]);
    expect(source.missingCredentials).toContain('secret');
    await cli([
      'connection',
      'update',
      source.id,
      '--secret',
      `secret=${'x'.repeat(40)}`,
      '--config',
      '{"signature":{"algorithm":"none"}}',
    ]);
    const hidden = await cli(['connection', 'webhook', source.id]);
    expect(hidden).toMatchObject({ url: null, urlContainsSecret: true });
    expect(JSON.stringify(hidden)).not.toContain('x'.repeat(40));
    expect(await cli(['connection', 'webhook', source.id, '--reveal'])).toMatchObject({
      url: expect.stringContaining('x'.repeat(40)),
    });
    const payload = join(dir, 'dry-push.json');
    await writeFile(payload, JSON.stringify({ users: [{ id: 'dry-user', name: 'Dry User' }] }));
    const dry = await cli(['sources', 'push', source.id, '--file', payload, '--dry-run']);
    expect(dry).toMatchObject({ dryRun: true });
    expect(dry).not.toHaveProperty('inbound_event_id');
  });
  it('passes --rotate-delivery-token through, which a source with no gateway refuses', async () => {
    const { id } = await cli<{ id: string }>([
      'connection',
      'create',
      '--kind',
      'github',
      '--config',
      '{"org":"acme"}',
      '--secret',
      'webhook_secret=test-hook',
    ]);
    expect(await cli(['connection', 'webhook', id])).toMatchObject({ status: 'ready' });
    const refused = await cli(['connection', 'webhook', id, '--rotate-delivery-token']);
    expect(refused).toMatchObject({
      status: 'unavailable',
      transport: 'direct',
      hint: expect.stringContaining('Prepare an Event Gateway route'),
    });
    expect(refused).not.toHaveProperty('deliveryTokenRotation');
  }, 180_000);
  it('explains a finish-only no-op without printing the saved secret URL', async () => {
    const id = await t.db.tenant(workspace, (tx) => seedConnection(tx, 'generic'));
    const secret = randomBytes(32).toString('hex');
    const url = `https://hooks.example.test/source/${secret}`;
    vi.stubEnv('OCMGR_MASTER_KEYS', key);
    try {
      await t.db.tenant(workspace, (tx) =>
        setCredentials(tx, id, { secret, hookdeckState: JSON.stringify({ url }) }),
      );
    } finally {
      vi.unstubAllEnvs();
    }
    const result = await cli<{ hint: string }>([
      'connection',
      'webhook',
      id,
      '--finish-pending-rotation-only',
    ]);
    expect(result).toMatchObject({ url: null, status: 'unavailable', urlContainsSecret: true });
    expect(result.hint).toContain('No gateway credential rotation is pending.');
    expect(result.hint).toContain(`ocmgr connection webhook ${id} --dry-run --reveal`);
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(await cli(['connection', 'webhook', id, '--dry-run', '--reveal'])).toMatchObject({
      url,
    });
  });
  it('rotates through the CLI against a stubbed gateway, printing no key', async () => {
    // The real command in a real process, with `fetch` replaced before it loads.
    // Each run is its own process, so the stub keeps the gateway's state in a file.
    const stub = join(dir, 'gateway-stub.mjs'),
      gateway = join(dir, 'gateway.json');
    await writeFile(gateway, JSON.stringify({ destination: null, writes: [] }));
    await writeFile(
      stub,
      `import { readFileSync, writeFileSync } from 'node:fs';
const file = ${JSON.stringify(gateway)};
const source = { id: 'src', url: 'https://hooks.example.test/s', type: 'GITHUB', authenticated: true };
const route = { id: 'conn', source, destination: { id: 'dst' }, rules: [] };
globalThis.fetch = async (url, init) => {
  const target = new URL(String(url));
  if (target.hostname !== 'api.hookdeck.com') throw new Error('unexpected host');
  const name = target.pathname.split('/').at(-1);
  const state = JSON.parse(readFileSync(file, 'utf8'));
  if (!init?.body)
    return Response.json(
      name === 'conn'
        ? route
        : name === 'dst'
          ? { id: 'dst', type: 'HTTP', config: state.destination }
          : { models: [] },
    );
  const body = JSON.parse(init.body);
  state.writes.push({ name, body });
  if (name === 'destinations' || name === 'dst') state.destination = body.config;
  writeFileSync(file, JSON.stringify(state));
  if (name === 'sources') return Response.json(source);
  if (name === 'connections') return Response.json(route);
  const { auth: _auth, ...visible } = body.config;
  return Response.json({ id: 'dst', type: 'HTTP', config: visible });
};
`,
    );
    const { id } = await cli<{ id: string }>([
      'connection',
      'create',
      '--kind',
      'github',
      '--config',
      '{"org":"acme"}',
      '--secret',
      'webhook_secret=test-hook',
    ]);
    const webhook = async (...flags: string[]) => {
      const { stdout, stderr } = await execute(
        process.execPath,
        ['--import', stub, CLI_BIN, 'connection', 'webhook', id, ...flags, '--json'],
        {
          env: {
            ...process.env,
            DATABASE_URL: t.url,
            OCMGR_WORKSPACE: workspace,
            OCMGR_MASTER_KEYS: key,
            OCMGR_HOOKDECK_API_KEY: 'stubbed-gateway-key',
            OCMGR_PUBLIC_URL: 'https://app.example.test',
          },
          timeout: 90000,
        },
      );
      return { stdout, stderr };
    };
    expect(JSON.parse((await webhook()).stdout)).toMatchObject({ status: 'ready' });
    const readGateway = async () =>
      JSON.parse(await readFile(gateway, 'utf8')) as {
        destination: { auth: { api_key: string } };
        writes: { name: string }[];
      };
    const prepared = await readGateway();
    const rotated = await webhook('--rotate-delivery-token');
    expect(JSON.parse(rotated.stdout)).toMatchObject({
      status: 'ready',
      transport: 'hookdeck',
      deliveryTokenRotation: 'complete',
    });
    const after = await readGateway();
    expect(JSON.parse((await webhook('--finish-pending-rotation-only')).stdout)).toMatchObject({
      status: 'unavailable',
      hint: 'No gateway credential rotation is pending.',
    });
    expect(await readGateway()).toEqual(after);
    expect(after.writes.slice(prepared.writes.length).map((write) => write.name)).toEqual(['dst']);
    expect(after.destination.auth.api_key).not.toBe(prepared.destination.auth.api_key);
    for (const output of [rotated.stdout, rotated.stderr]) {
      expect(output).not.toContain(after.destination.auth.api_key);
      expect(output).not.toContain(prepared.destination.auth.api_key);
    }
  }, 180_000);
  it('creates a source, validates it, pushes a bounded file, lists and replays; dry-run writes nothing', async () => {
    const { id } = await cli<{ id: string }>([
      'connection',
      'create',
      '--kind',
      'generic',
      '--config',
      '{}',
      '--secret',
      'secret=test-hook',
    ]);
    expect(await cli(['connection', 'verify', id])).toMatchObject({ ok: true });
    const file = join(dir, 'payload.json');
    await writeFile(file, JSON.stringify({ users: [{ id: 'cli-user', name: 'CLI User' }] }));
    await cli(['sources', 'push', id, '--file', file, '--dry-run']);
    expect(await cli(['inbound', 'list'])).toMatchObject({ events: [] });
    const receipt = await cli<{ inbound_event_id: string }>([
      'sources',
      'push',
      id,
      '--file',
      file,
    ]);
    expect(await cli(['inbound', 'show', receipt.inbound_event_id])).toMatchObject({
      status: 'received',
      payloadVisible: false,
    });
    const replay = await cli<{ inbound_event_id: string }>([
      'inbound',
      'replay',
      receipt.inbound_event_id,
    ]);
    expect(await cli(['inbound', 'show', replay.inbound_event_id])).toMatchObject({
      replayedFrom: receipt.inbound_event_id,
    });
    expect(await cli(['connection', 'show', id])).toMatchObject({ inbound: { last24h: 2 } });
    // A push is history unless `--live` says otherwise.
    const live = join(dir, 'live.json');
    await writeFile(live, JSON.stringify({ users: [{ id: 'cli-live', name: 'CLI Live' }] }));
    const liveReceipt = await cli<{ inbound_event_id: string }>([
      'sources',
      'push',
      id,
      '--file',
      live,
      '--live',
    ]);
    const adapters = await t.db.tenant(workspace, (tx) =>
      tx
        .select({ id: schema.inboundEvents.id, adapter: schema.inboundEvents.adapter })
        .from(schema.inboundEvents)
        .where(
          inArray(schema.inboundEvents.id, [
            receipt.inbound_event_id,
            liveReceipt.inbound_event_id,
          ]),
        ),
    );
    expect(Object.fromEntries(adapters.map((a) => [a.id, a.adapter]))).toEqual({
      [receipt.inbound_event_id]: 'push',
      [liveReceipt.inbound_event_id]: 'connector',
    });
  });
  it('pushes manual metadata through the same CLI without a prior connection', async () => {
    const person = await t.db.tenant(workspace, async (tx) =>
      seedIdentity(tx, await seedConnection(tx)),
    );
    const file = join(dir, 'manual.json');
    await writeFile(
      file,
      JSON.stringify({
        member_id: person.memberId,
        id: 'manual-cli',
        type: 'talk',
        title: 'Meetup talk',
        occurred_at: new Date().toISOString(),
      }),
    );
    const receipt = await cli<{ inbound_event_id: string }>([
      'sources',
      'push',
      'manual',
      '--file',
      file,
    ]);
    expect(await cli(['inbound', 'show', receipt.inbound_event_id])).toMatchObject({
      status: 'received',
    });
  });
});
