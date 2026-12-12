import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';

describe.skipIf(databaseUrl() === null)('act CLI', () => {
  let t: TestDatabase;
  let workspace: string;
  let dir: string;
  beforeAll(async () => {
    t = await freshDatabase();
    workspace = await seedWorkspace(t.system);
    dir = await mkdtemp(join(tmpdir(), 'ocmgr-act-'));
  });
  afterAll(async () => {
    await t?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });
  const cli = (args: string[], off = false) =>
    spawnSync(process.execPath, ['packages/cli/dist/bin.js', 'act', ...args, '--json'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        DATABASE_URL: t.url,
        OCMGR_WORKSPACE: workspace,
        OCMGR_EXPLORE: off ? 'off' : 'on',
        OCMGR_AUTH_SECRET: 'test-only-act-cli-signing-key',
      },
    });
  it('runs code and files through the same schema and returns JSON logs', async () => {
    const code = 'console.log("ready"); return await ocmgr.call("list_tags", {})';
    const file = join(dir, 'read.js');
    await writeFile(file, code);
    const inline = cli(['--code', code]);
    const fromFile = cli(['--file', file]);
    expect(inline.status, inline.stderr).toBe(0);
    expect(fromFile.status, fromFile.stderr).toBe(0);
    const a = JSON.parse(inline.stdout),
      b = JSON.parse(fromFile.stdout);
    expect(a.stats.ms).toBeGreaterThanOrEqual(0);
    expect(b.stats.ms).toBeGreaterThanOrEqual(0);
    expect({ ...a, stats: { ...a.stats, ms: 0 } }).toEqual({ ...b, stats: { ...b.stats, ms: 0 } });
    expect(JSON.parse(inline.stdout)).toMatchObject({
      logs: ['["ready"]'],
      truncated: false,
      value: { tags: [] },
    });
  });
  it('accepts dry-run plans and enforces a supplied hash', () => {
    const dry = cli(['--code', 'return 7', '--dry-run']);
    expect(dry.status, dry.stderr).toBe(0);
    const plan = JSON.parse(dry.stdout);
    expect(plan.plan).toEqual([]);
    expect(plan.plan_hash).toMatch(/^[a-f0-9]{64}$/);
    const real = cli(['--code', 'return 7', '--plan-hash', plan.plan_hash]);
    expect(real.status, real.stderr).toBe(0);
    expect(JSON.parse(real.stdout).value).toBe(7);
    const mismatch = cli(['--code', 'return 7', '--plan-hash', '0'.repeat(64)]);
    expect(mismatch.status).toBe(2);
    expect(JSON.parse(mismatch.stdout).error.code).toBe('CONFLICT');
  });
  it('resumes a checkpoint through the continuation flag with identical code', () => {
    const code =
      'const saved=ocmgr.resume(); if(saved)return saved; ocmgr.checkpoint({cursor:7,cutoff:ocmgr.cutoff()}); return {partial:true};';
    const first = cli(['--code', code]);
    expect(first.status, first.stderr).toBe(0);
    const token = JSON.parse(first.stdout).continuation;
    expect(token).toEqual(expect.any(String));
    const resumed = cli(['--code', code, '--continuation', token]);
    expect(resumed.status, resumed.stderr).toBe(0);
    expect(JSON.parse(resumed.stdout).value).toMatchObject({
      cursor: 7,
      cutoff: expect.any(String),
    });
  });

  it('requires exactly one input and honours the operator switch', () => {
    for (const args of [[], ['--code', 'return 1', '--file', 'missing']])
      expect(cli(args).status).not.toBe(0);
    const failed = cli(['--code', 'throw new Error("bad")']);
    expect(failed.status).toBe(2);
    expect(JSON.parse(failed.stdout).error.code).toBe('SANDBOX');
    const off = cli(['--code', 'return 1'], true);
    expect(off.status).toBe(2);
    expect(off.stdout + off.stderr).toContain('OCMGR_EXPLORE=off');
  });
});
