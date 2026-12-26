import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLI_BIN } from '../../db/test/cli-build.js';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';

const exec = promisify(execFile);
describe.skipIf(databaseUrl() === null)('gateway CLI parity', () => {
  let t: TestDatabase, ws: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
  });
  afterAll(async () => {
    await t?.close();
  });
  const run = (args: string[]) =>
    exec(process.execPath, [CLI_BIN, 'gateway', ...args, '--json'], {
      env: {
        ...process.env,
        DATABASE_URL: t.url,
        OCMGR_WORKSPACE: ws,
        OCMGR_PUBLIC_URL: 'https://datum.example',
      },
    });
  const json = async (args: string[]) => JSON.parse((await run(args)).stdout);
  it('supports all nine commands and rolls back mutations under dry-run', async () => {
    const create = [
      'create',
      '--slug',
      'vendor',
      '--display-name',
      'Vendor',
      '--url',
      'https://vendor.example/mcp',
      '--auth-mode',
      'cimd',
    ];
    expect(await json([...create, '--dry-run'])).toMatchObject({ dryRun: true });
    expect(await json(['list'])).toMatchObject({ servers: [] });
    const server = await json(create);
    expect(await json(['show', server.id])).toMatchObject({
      connected: false,
      policy: { fields: [] },
    });
    expect(await json(['list'])).toMatchObject({ servers: [{ id: server.id }] });
    await json(['update', server.id, '--display-name', 'Dry', '--dry-run']);
    expect(await json(['show', server.id])).toMatchObject({ display_name: 'Vendor' });
    await json(['update', server.id, '--display-name', 'Updated']);
    await json(['policy', server.id, '--policy', '{"fields":["email"]}', '--dry-run']);
    expect(await json(['show', server.id])).toMatchObject({ policy: { fields: [] } });
    await json(['policy', server.id, '--policy', '{"fields":["email"],"tools":["send"]}']);
    expect(await json(['connect', server.id])).toMatchObject({
      human_url: expect.stringContaining('/connect/gateway/start?server='),
    });
    expect(await json(['preview', server.id, '--tool', 'send', '--arguments', '{}'])).toMatchObject(
      { references: [], would_call: true },
    );
    expect(await json(['resolutions'])).toMatchObject({ resolutions: [] });
    await json(['delete', server.id, '--dry-run']);
    expect(await json(['show', server.id])).toHaveProperty('id', server.id);
    expect(await json(['delete', server.id])).toMatchObject({ deleted: true });
    expect(await json(['list'])).toMatchObject({ servers: [] });
  });
});
