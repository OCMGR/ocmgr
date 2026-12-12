import { spawnSync } from 'node:child_process';
import { DigestOutput } from '@ocmgr/engine';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';

const BIN = new URL('../dist/bin.js', import.meta.url).pathname;
describe.skipIf(databaseUrl() === null)('digest CLI', () => {
  let t: TestDatabase;
  let ws: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
  });
  afterAll(async () => {
    await t?.close();
  });
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, [BIN, 'digest', ...args], {
      encoding: 'utf8',
      env: { ...process.env, DATABASE_URL: t.url, OCMGR_WORKSPACE: ws },
    });
  it('returns schema-derived JSON, optional sections and copyable text', () => {
    const json = cli('--json', '--period', '28d', '--sections', 'needs_you', '--format', 'text');
    expect(json.status, json.stderr).toBe(0);
    const result = DigestOutput.parse(JSON.parse(json.stdout));
    expect(result.kpis).toBeUndefined();
    expect(result.period.kind).toBe('28d');
    expect(result.text).toContain('Nothing needs you');
    const text = cli('--format', 'text');
    expect(text.status, text.stderr).toBe(0);
    expect(text.stdout).toMatch(/^Community · Last week/);
    expect(text.stdout).toContain('Active members: 0');
  });
  it('refuses invalid enums and empty sections before querying', () => {
    for (const args of [
      ['--period', 'today'],
      ['--sections', ''],
      ['--format', 'csv'],
    ]) {
      const r = cli(...args, '--json');
      expect(r.status).toBe(2);
      expect(JSON.parse(r.stderr).error.code).toBe('USAGE');
    }
  });
});
