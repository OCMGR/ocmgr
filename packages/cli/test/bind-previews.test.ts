import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CLI_BIN } from '../../db/test/cli-build.js';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { checkBackfill, checkBulk, mappings } from '../../engine/test/preview-cases.js';
import { fakeDeliveryServer } from '../../events/test/fake-server.js';
import { checkReplay } from '../../events/test/replay-case.js';

describe.skipIf(databaseUrl() === null)('bind previews at the terminal', () => {
  let t: TestDatabase;
  let ws: string;
  let fake: Awaited<ReturnType<typeof fakeDeliveryServer>>;
  beforeAll(async () => {
    t = await freshDatabase();
    fake = await fakeDeliveryServer();
  });
  beforeEach(async () => {
    ws = await seedWorkspace(t.system);
  });
  afterAll(async () => {
    await fake?.close();
    await t?.close();
  });
  async function cli<T>(...args: string[]): Promise<T> {
    try {
      const { stdout } = await promisify(execFile)(process.execPath, [CLI_BIN, ...args, '--json'], {
        env: {
          ...process.env,
          DATABASE_URL: t.url,
          OCMGR_WORKSPACE: ws,
          OUTPOST_URL: fake.url,
          OUTPOST_API_KEY: 'test-key',
        },
      });
      return JSON.parse(stdout) as T;
    } catch (failure) {
      const { code, stderr } = failure as { code: number; stderr: string };
      const { error } = JSON.parse(stderr.trim().split('\n').at(-1) ?? '{}');
      expect(code, stderr).toBe(error.code === 'USAGE' ? 2 : 6);
      throw error;
    }
  }
  it.each(mappings)('binds %s', async (mapping) => {
    await checkBackfill(
      t,
      ws,
      mapping,
      (sink) => cli('sink', 'backfill', sink, '--preview'),
      (sink, version) =>
        cli('sink', 'backfill', sink, ...(version ? ['--scope-version', version] : [])),
    );
  });
  it('checks bulk undo and preserves the inclusive timestamp', async () => {
    const args = (id: string) => ['merge', 'bulk-undo', '--connection', id, '--reason', 'test'];
    await checkBulk(
      t,
      ws,
      (id) => cli(...args(id), '--dry-run'),
      (id, review) =>
        cli(
          ...args(id),
          ...(review ? ['--until', review.until, '--scope-version', review.scopeVersion] : []),
        ),
    );
  });
  it('bounds replay', async () => {
    await checkReplay(t, ws, (input) =>
      cli(
        'events',
        'publish',
        ...(input.dry_run ? ['--dry-run'] : []),
        ...(input.since ? ['--since', input.since] : []),
        ...(input.through_position ? ['--through', input.through_position] : []),
      ),
    );
  });
  it('rejects versioned previews and invalid replay arguments', async () => {
    const version = 'a'.repeat(64);
    for (const flag of ['--preview', '--dry-run'])
      await expect(
        cli('sink', 'backfill', ws, flag, '--scope-version', version),
      ).rejects.toMatchObject({ code: 'USAGE' });
    await expect(
      cli(
        'merge',
        'bulk-undo',
        '--connection',
        ws,
        '--reason',
        'test',
        '--dry-run',
        '--scope-version',
        version,
      ),
    ).rejects.toMatchObject({ code: 'USAGE' });
    await expect(cli('events', 'publish', '--through', 'invalid')).rejects.toMatchObject({
      code: 'USAGE',
    });
    await expect(cli('events', 'publish', '--through', '0', '--id', ws)).rejects.toMatchObject({
      code: 'USAGE',
    });
  });
});
