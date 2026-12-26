import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLI_BIN } from '../../db/test/cli-build.js';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';

const exec = promisify(execFile);

describe.skipIf(databaseUrl() === null)('agent privacy CLI', () => {
  let t: TestDatabase;
  let ws: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
  });
  afterAll(async () => {
    await t?.close();
  });
  const run = (args: string[]) =>
    exec(process.execPath, [CLI_BIN, ...args], {
      env: { ...process.env, DATABASE_URL: t.url, OCMGR_WORKSPACE: ws },
    });
  const json = async (args: string[]) => JSON.parse((await run([...args, '--json'])).stdout);
  it('sets and reads agent privacy, honours dry-run and rejects invalid modes', async () => {
    expect(
      await json(['workspace', 'settings', 'set', '--agent-privacy', 'masked']),
    ).toHaveProperty('agent_privacy', 'masked');
    await json(['workspace', 'settings', 'set', '--agent-privacy', 'pseudonymous', '--dry-run']);
    expect(await json(['workspace', 'settings', 'show'])).toHaveProperty('agent_privacy', 'masked');
    await expect(
      json(['workspace', 'settings', 'set', '--agent-privacy', 'invalid']),
    ).rejects.toThrow();
  });
  it('creates explicit-purpose keys and shows purpose in JSON and tables', async () => {
    const key = await json([
      'apikey',
      'create',
      '--name',
      'integration',
      '--purpose',
      'integration',
    ]);
    expect(key.purpose).toBe('integration');
    const agent = await json(['apikey', 'create', '--name', 'agent', '--purpose', 'agent']);
    expect(agent.purpose).toBe('agent');
    expect((await json(['apikey', 'list'])).keys).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: key.id, purpose: 'integration' }),
        expect.objectContaining({ id: agent.id, purpose: 'agent' }),
      ]),
    );
    const table = (await run(['apikey', 'list'])).stdout;
    expect(table).toContain('purpose');
    expect(table).toContain('integration');
    expect(table).not.toContain(key.token);
    await expect(
      json(['apikey', 'create', '--name', 'bad', '--purpose', 'invalid']),
    ).rejects.toThrow();
  });
  it('updates custom fields, supports both visibility flags and rolls back a dry run', async () => {
    await t.db.tenant(ws, (tx) =>
      tx.insert(schema.customFields).values({ key: 'plan', name: 'Plan' }),
    );
    expect(
      await json([
        'custom-fields',
        'update',
        'plan',
        '--agent-visible',
        '--name',
        'Tier',
        '--description',
        'Paid plan',
      ]),
    ).toMatchObject({ agentVisible: true, name: 'Tier', description: 'Paid plan' });
    await json(['custom-fields', 'update', 'plan', '--name', 'Dry run', '--dry-run']);
    expect((await json(['custom-fields', 'list'])).fields[0]).toMatchObject({
      agentVisible: true,
      name: 'Tier',
    });
    expect(await json(['custom-fields', 'update', 'plan', '--no-agent-visible'])).toHaveProperty(
      'agentVisible',
      false,
    );
    // A flag-shaped description is data. Only parsed options can change visibility.
    const update = ['custom-fields', 'update', 'plan'];
    expect(await json([...update, '--description=--agent-visible'])).toMatchObject({
      agentVisible: false,
      description: '--agent-visible',
    });
    await expect(json([...update, '--description', '--agent-visible'])).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining('--description'),
    });
    expect(await json([...update, '--agent-visible', '--no-agent-visible'])).toHaveProperty(
      'agentVisible',
      false,
    );
    await expect(json(update)).rejects.toThrow();
  });
});
