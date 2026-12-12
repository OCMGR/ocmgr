/**
 * `probeWritable`: the one answer three checks and the nightly backup share.
 *
 * The thing it must never do is not return — a `doctor` that hangs is worse
 * than a failed check — and the thing it must not do quietly is decide who
 * else may read the directory it created on the way to finding out.
 */
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { probeWritable } from '../src/fs-probe.js';

const scratch = () => mkdtempSync(join(tmpdir(), 'cf-fs-probe-'));

describe('probeWritable', () => {
  it('creates the directory and leaves no probe behind', async () => {
    const dir = join(scratch(), 'a', 'b', 'c');
    expect((await probeWritable(dir, '.probe')).ok).toBe(true);
    expect(statSync(dir).isDirectory()).toBe(true);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('lets concurrent checks probe the same directory independently', async () => {
    const dir = scratch();
    const results = await Promise.all(
      Array.from({ length: 20 }, () => probeWritable(dir, '.probe')),
    );
    expect(results.every((result) => result.ok)).toBe(true);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('creates parents at the umask, and only the leaf at the mode asked for', async () => {
    /*
     * A 0700 walk from the root is not what `mkdir -p` does, and the difference
     * is not academic: `OCMGR_BACKUP_DIR=/srv/ocmgr/backups` would make `/srv`
     * unreadable to everybody but uid 1000, and `/data` — which a bind mount, a
     * backup sidecar and an operator with a shell all read — would stop being
     * traversable the moment `doctor` was the thing that created it.
     */
    const root = scratch();
    const dir = join(root, 'parent', 'leaf');
    expect((await probeWritable(dir, '.probe', { mode: 0o700 })).ok).toBe(true);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(root, 'parent')).mode & 0o777).not.toBe(0o700);
  });

  it('leaves a directory that already exists at the mode it has', async () => {
    const root = scratch();
    expect((await probeWritable(root, '.probe', { mode: 0o700 })).ok).toBe(true);
    // `mkdtemp` makes 0700 already, so widen it first and check the probe does
    // not narrow it back: mkdir on an existing directory is EEXIST, not chmod.
    const dir = join(root, 'open');
    expect((await probeWritable(dir, '.probe')).ok).toBe(true);
    const before = statSync(dir).mode & 0o777;
    expect((await probeWritable(dir, '.probe', { mode: 0o700 })).ok).toBe(true);
    expect(statSync(dir).mode & 0o777).toBe(before);
  });

  it('answers at once when a segment of the path is a file', async () => {
    // ENOTDIR on every platform; recursive mkdir under /proc can hang.
    const root = scratch();
    const file = join(root, 'file');
    writeFileSync(file, '');
    const started = Date.now();
    const r = await probeWritable(join(file, 'under'), '.probe');
    expect(r.ok).toBe(false);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('reports the clock rather than waiting out a path that never answers', async () => {
    const r = await probeWritable(join(scratch(), 'x'), '.probe', { ms: 0 });
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.error).toContain('gave up after');
  });

  it.each(['file', 'symlink'])(
    'preserves a preexisting writable %s at the probe path',
    async (kind) => {
      const dir = scratch();
      const probe = join(dir, '.probe');
      const target = kind === 'symlink' ? join(dir, 'operator-data') : probe;
      writeFileSync(target, 'operator-owned content');
      if (kind === 'symlink') symlinkSync(target, probe);

      expect((await probeWritable(dir, '.probe')).ok).toBe(true);
      // Cleanup also must leave both the entry and its target alone.
      await new Promise((done) => setTimeout(done, 200));
      expect(existsSync(probe)).toBe(true);
      expect(readFileSync(target, 'utf8')).toBe('operator-owned content');
      expect(lstatSync(probe).isSymbolicLink()).toBe(kind === 'symlink');
    },
  );

  it('does not remove a file it never wrote', async () => {
    /*
     * Cleanup may delete only the probe this call wrote. A unique probe name
     * leaves existing entries alone, regardless of their permissions: a
     * read-only diagnostic must not delete an operator's file.
     */
    const dir = scratch();
    const probe = join(dir, '.probe');
    writeFileSync(probe, 'left by an earlier run');
    chmodSync(probe, 0o444);
    const r = await probeWritable(dir, '.probe');
    expect(r.ok).toBe(true);
    await new Promise((done) => setTimeout(done, 200));
    expect(existsSync(probe)).toBe(true);
    expect(readFileSync(probe, 'utf8')).toBe('left by an earlier run');
  });

  it('leaves nothing behind when the clock is what answered', async () => {
    // `Promise.race` stops waiting; it does not cancel. Whatever the abandoned
    // sequence goes on to write, the directory has to come out empty.
    const dir = scratch();
    const r = await probeWritable(dir, '.probe', { ms: 0 });
    expect(r.ok).toBe(false);
    await new Promise((done) => setTimeout(done, 200));
    expect(readdirSync(dir)).toEqual([]);
  });

  it('does not build the path it has already said it cannot write to', async () => {
    /*
     * `Promise.race` does not cancel the abandoned sequence. After a timeout,
     * it must stop walking the path: a check that reports a directory unusable
     * must not then create it.
     */
    const root = scratch();
    const dir = join(root, 'a', 'b', 'c');
    const r = await probeWritable(dir, '.probe', { ms: 0, mode: 0o700 });
    expect(r.ok).toBe(false);
    await new Promise((done) => setTimeout(done, 200));
    expect(existsSync(join(root, 'a'))).toBe(false);
  });

  it('does not report a budget of nothing as a negative number of seconds', async () => {
    const r = await probeWritable(join(scratch(), 'x'), '.probe', { ms: -5 });
    expect(r.ok === false && r.error).toContain('gave up after 0s');
  });
});
