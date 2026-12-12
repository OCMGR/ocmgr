import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';

describe.skipIf(databaseUrl() === null)('default reports CLI', () => {
  let t: TestDatabase;
  const cli = (args: string[], workspace?: string) => {
    const r = spawnSync(process.execPath, ['packages/cli/dist/bin.js', ...args, '--json'], {
      cwd: new URL('../../..', import.meta.url),
      encoding: 'utf8',
      env: { ...process.env, DATABASE_URL: t.url, OCMGR_WORKSPACE: workspace },
    });
    expect(r.status, r.stderr).toBe(0);
    return JSON.parse(r.stdout);
  };
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());
  it('creates six reports with three pins and previews missing defaults without writing', async () => {
    const ws = cli(['workspace', 'create', '--name', 'CLI defaults']);
    const reports = cli(['reports', 'list'], ws.id).reports;
    expect(reports).toHaveLength(6);
    expect(reports.filter((r: { pinned: boolean }) => r.pinned)).toHaveLength(3);
    const empty = await seedWorkspace(t.system);
    expect(cli(['reports', 'restore-defaults', '--dry-run'], empty).added).toHaveLength(6);
    expect(cli(['reports', 'list'], empty).reports).toHaveLength(0);
    expect(cli(['reports', 'restore-defaults'], empty).added).toHaveLength(6);
    expect(cli(['reports', 'restore-defaults'], empty).kept).toHaveLength(6);
  });
});
