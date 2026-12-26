/**
 * The error contract at the outermost edge: whatever a command throws, a
 * failure is one `{"error": …}` object on stderr and the exit code its code
 * names. `withOutput` keeps that promise for anything an *action* throws; this
 * is about the throws that happen before one runs.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Io } from '../src/output.js';
import { run } from '../src/program.js';

function capture(): Io & { out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, stdout: (t) => out.push(t), stderr: (t) => err.push(t) };
}

/** Run with the environment a fresh terminal has, whatever this suite set up. */
async function withoutDatabaseUrl<T>(fn: () => Promise<T>): Promise<T> {
  const previous = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  try {
    return await fn();
  } finally {
    if (previous !== undefined) process.env.DATABASE_URL = previous;
  }
}

describe('run()', () => {
  it.each([
    ['--actor', ['tags', 'create', 'demo', '--actor', '--dry-run']],
    ['--actor', ['tags', 'create', 'demo', '--actor', '--dryrun']],
    ['--actor', ['--actor', '--dry-run', 'tags', 'create', 'demo', '--actor', 'operator']],
    ['--actor', ['members', 'search', '--actor']],
    ['--company', ['members', 'search', '--company', '--team']],
    ['--company', ['members', 'search', '--company', '--limit=2']],
    ['--company', ['members', 'search', '--company', '--dry-run', 'demo']],
    ['--actor', ['members', 'search', '--json', '--actor', '--']],
    ['--tag', ['members', 'search', '--tag', '--team']],
  ] as const)('requires a value for %s before the next option in %j', async (flag, args) => {
    const io = capture();
    const code = await withoutDatabaseUrl(() => run([...args, '--json'], io));
    expect(code).toBe(2);
    expect(io.out).toEqual([]);
    expect(JSON.parse(io.err.join(''))).toMatchObject({
      error: { code: 'USAGE', message: expect.stringContaining(flag) },
    });
  });

  it.each([
    'not-a-url',
    'https://user:restore-secret@example.com/database',
    'postgres://example.com:invalid/database',
    'postgres://user:restore-secret%ZZ@example.com/database',
    'postgres://user:restore-secret@example.com/host=other.example',
    'postgres://user:restore-secret@example.com/postgres://other.example/database',
  ])('refuses an invalid restore destination before looking for a dump: %s', async (into) => {
    const io = capture();
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
      io.err.push(String(text));
      return true;
    });
    try {
      const code = await withoutDatabaseUrl(() =>
        run(['restore', '/no/such/review-dump', '--into', into, '--json'], io),
      );
      expect(code).toBe(2);
      expect(JSON.parse(io.err.join(''))).toMatchObject({
        error: { code: 'USAGE', message: expect.stringContaining('--into') },
      });
      expect(io.err.join('')).not.toContain('restore-secret');
    } finally {
      stderr.mockRestore();
    }
  });

  it.each(['list', 'export'])(
    'reports malformed organisations %s filters as USAGE before opening the database',
    async (command) => {
      const io = capture();
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
        io.err.push(String(text));
        return true;
      });
      const code = await withoutDatabaseUrl(() =>
        run(
          [
            'organisations',
            command,
            '--workspace',
            '00000000-0000-0000-0000-000000000001',
            '--filter',
            '{broken',
            '--json',
          ],
          io,
        ),
      );
      stderr.mockRestore();
      expect(code).toBe(2);
      expect(JSON.parse(io.err.join(''))).toMatchObject({
        error: { code: 'USAGE', message: expect.stringContaining('--filter') },
      });
    },
  );

  /**
   * The `events` group checks `DATABASE_URL` from a `preAction` hook, outside
   * `withOutput`. The outer error handler must preserve its CONFIG exit code
   * and JSON shape instead of emitting an unhandled rejection.
   */
  it('renders a CliError thrown from a group preAction hook as the envelope', async () => {
    const io = capture();
    const code = await withoutDatabaseUrl(() => run(['events', 'list', '--json'], io));
    expect(code).toBe(2);
    expect(io.out).toEqual([]);
    expect(JSON.parse(io.err.join(''))).toEqual({
      error: {
        code: 'CONFIG',
        message: 'DATABASE_URL is not set',
        hint: expect.stringContaining('DATABASE_URL='),
      },
    });
  });

  it('writes the same failure as two lines without --json', async () => {
    const io = capture();
    const code = await withoutDatabaseUrl(() => run(['events', 'list'], io));
    expect(code).toBe(2);
    expect(io.err.join('')).toContain('error (CONFIG): DATABASE_URL is not set');
    expect(io.err.join('')).toContain('hint: Export DATABASE_URL=');
  });

  /*
   * `prune` keeps the newest `keep` dumps and deletes the rest. NaN or 0
   * could delete every dump, including the one just written, so invalid
   * `--keep` values must be refused before anything runs.
   */
  it.each(['abc', '0', '-1', '1.5', ''])(
    'refuses backup --keep %j as USAGE before taking a dump',
    async (keep) => {
      const io = capture();
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
        io.err.push(String(text));
        return true;
      });
      const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((text) => {
        io.out.push(String(text));
        return true;
      });
      const previous = process.env.DATABASE_URL;
      process.env.DATABASE_URL = 'postgres://nobody@127.0.0.1:1/nothing';
      try {
        const code = await run(['backup', '--keep', keep, '--dry-run', '--json'], io);
        expect(code).toBe(2);
        expect(io.out).toEqual([]);
        expect(JSON.parse(io.err.join(''))).toMatchObject({
          error: { code: 'USAGE', message: expect.stringContaining('--keep') },
        });
      } finally {
        stderr.mockRestore();
        stdout.mockRestore();
        process.exitCode = undefined;
        if (previous === undefined) delete process.env.DATABASE_URL;
        else process.env.DATABASE_URL = previous;
      }
    },
  );

  it('names the problem when a group is run with no subcommand', async () => {
    const io = capture();
    expect(await run(['members', '--json'], io)).toBe(2);
    const { error } = JSON.parse(io.err.join('')) as { error: { code: string; message: string } };
    expect(error.code).toBe('USAGE');
    expect(error.message).not.toContain('outputHelp');
    expect(error.message).toContain('subcommand');
  });

  it('does not mistake a positional --json for a request for machine-readable errors', async () => {
    const io = capture();
    expect(await run(['members', 'search', '--company', '--team', '--', '--json'], io)).toBe(2);
    expect(io.err.join('')).toMatch(/^error \(USAGE\): --company/);
  });

  it('still renders a commander usage error as the envelope', async () => {
    const io = capture();
    expect(await run(['members', 'search', '--nope', '--json'], io)).toBe(2);
    expect(JSON.parse(io.err.join(''))).toMatchObject({ error: { code: 'USAGE' } });
  });
});
