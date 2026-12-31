import { access, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// `reports run --out` writes whatever the report selected, which can be
// personal data: it must be written like `export --out` (0600, never over an
// existing file) and not at all under --dry-run.
vi.mock('@ocmgr/engine', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@ocmgr/engine')>()),
  runReport: vi.fn(async () => ({
    columns: [{ name: 'email', type: 'text' }],
    rows: [{ email: 'ada@example.com' }],
    truncated: true,
    format: 'csv',
    data: 'email\nada@example.com\n',
  })),
}));
vi.mock('../src/context.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/context.js')>()),
  openHandles: () => ({ pool: {}, db: {}, close: async () => {} }),
}));

const { commandRoot } = await import('../src/command-root.js');
const { registerReports } = await import('../src/commands/reports.js');

const WS = '00000000-0000-4000-8000-000000000001';
const RID = '00000000-0000-4000-8000-000000000002';
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ocmgr-report-out-'));
  process.exitCode = undefined;
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  process.exitCode = undefined;
});

async function invoke(...args: string[]) {
  const program = commandRoot();
  registerReports(program);
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    await program.parseAsync(['--workspace', WS, ...args], { from: 'user' });
    return {
      stdout: stdout.mock.calls.map((c) => String(c[0])).join(''),
      stderr: stderr.mock.calls.map((c) => String(c[0])).join(''),
    };
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
}

const run = (...args: string[]) => invoke('--json', ...args);

it('keeps truncation warnings out of report CSV and JSON stdout', async () => {
  const args = ['reports', 'run', RID, '--format', 'csv'];
  const csv = await invoke(...args);
  expect(csv.stdout).toBe('email\nada@example.com\n');
  expect(csv.stderr).toMatch(/truncated/i);
  const json = await run(...args);
  expect(JSON.parse(json.stdout).truncated).toBe(true);
  expect(json.stderr).toBe('');
});

it('writes nothing under --dry-run', async () => {
  const path = join(dir, 'r.csv');
  const r = await run('--dry-run', 'reports', 'run', RID, '--format', 'csv', '--out', path);
  expect(r.stderr).toBe('');
  expect(JSON.parse(r.stdout)).toMatchObject({ out: path, rows: 1, dryRun: true, truncated: true });
  await expect(access(path)).rejects.toThrow();
});

it('creates the file owner-only and refuses to overwrite one', async () => {
  const path = join(dir, 'r.csv');
  await run('reports', 'run', RID, '--format', 'csv', '--out', path);
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  expect(await readFile(path, 'utf8')).toBe('email\nada@example.com\n');

  const existing = join(dir, 'keep.csv');
  await writeFile(existing, 'mine');
  const r = await run('reports', 'run', RID, '--format', 'csv', '--out', existing);
  expect(JSON.parse(r.stderr).error.code).toBe('USAGE');
  expect(process.exitCode).toBe(2);
  expect(await readFile(existing, 'utf8')).toBe('mine');
});

/*
 * `--force` lets repeated reports replace a fixed output path atomically
 * while keeping the file owner-only.
 */
it('replaces an existing file under --force, owner-only, and names --force when refusing', async () => {
  const existing = join(dir, 'keep.csv');
  await writeFile(existing, 'mine', { mode: 0o644 });
  const refused = await run('reports', 'run', RID, '--format', 'csv', '--out', existing);
  expect(JSON.parse(refused.stderr).error.hint).toMatch(/--force/);
  process.exitCode = undefined;

  const r = await run('reports', 'run', RID, '--format', 'csv', '--out', existing, '--force');
  expect(JSON.parse(r.stdout)).toMatchObject({ out: existing, rows: 1, dryRun: false });
  expect(await readFile(existing, 'utf8')).toBe('email\nada@example.com\n');
  expect((await stat(existing)).mode & 0o777).toBe(0o600);
  expect(process.exitCode ?? 0).toBe(0);
  expect((await readdir(dir)).sort()).toEqual(['keep.csv']);
});
