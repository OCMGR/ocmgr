/**
 * "Can we write here?", asked in a way that always comes back.
 *
 * Three places ask it — `doctor`'s `data_dir` and `backup_target` checks, and
 * the nightly backup deciding whether it has anywhere to put a dump. On Linux
 * a recursive mkdir under `/proc` loops forever: the child returns ENOENT while
 * the parent plainly exists, and Node's recursive walk retries the child. A
 * `doctor` that never returns is worse than a failed check, so the probe is
 * raced against a clock and reports the clock as the failure.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { join, parse, resolve, sep } from 'node:path';

export const PROBE_TIMEOUT_MS = 10_000;

/**
 * `mkdir -p` one segment at a time, never `{recursive: true}`.
 *
 * Node's recursive mkdir is the thing that loops under `/proc` (the clock
 * below does not rescue it either: the retry chain starves the event loop, so
 * the timer never fires). Walking the segments with a plain mkdir each is one
 * syscall per level, EEXIST is fine, and anything else
 * — ENOENT for a parent that will not be created, EACCES, ENOTDIR — is the
 * answer, at once.
 *
 * `mode` applies to the **last** segment only, and the parents above it are
 * created at the process umask, which is what `mkdir -p` and Node's recursive
 * mkdir both do. Applying it the whole way up is not equivalent: a 0700 walk
 * from the root means `OCMGR_BACKUP_DIR=/srv/ocmgr/backups` on a fresh machine
 * creates `/srv` unreadable by anybody but uid 1000, and `/data` — which the
 * `data_dir` check probes and which a bind mount, a backup sidecar or an
 * operator with a shell all read — stops being traversable the moment doctor
 * is the thing that creates it. Only the backup directory asks for 0700, and
 * only for itself: a dump is the one file here that is the whole database.
 *
 * It reports what it **created**, newest last, and stops as soon as `cancelled`
 * says the answer has already been given. A probe that has
 * reported "this path cannot be written to" and then goes on building the path
 * has answered a question about a directory it made after saying so — and on a
 * failure the caller undoes the tree, so the machine is as it was.
 */
async function mkdirp(
  dir: string,
  mode: number | undefined,
  created: string[],
  cancelled: () => boolean,
): Promise<void> {
  const target = resolve(dir);
  const { root } = parse(target);
  const rel = target.slice(root.length);
  const segments = rel.split(sep).filter((s) => s !== '');
  let cur = root;
  for (const [i, segment] of segments.entries()) {
    if (cancelled()) return;
    cur = join(cur, segment);
    const last = i === segments.length - 1;
    try {
      await mkdir(cur, last && mode !== undefined ? { mode } : undefined);
      created.push(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
}

export type ProbeResult = { ok: true } | { ok: false; error: string };

export interface ProbeOptions {
  /** How long before the clock below answers instead. */
  ms?: number;
  /**
   * Mode for the probed directory when this call is what creates it. Its
   * parents are created at the umask whatever this says — see `mkdirp`. Unset
   * means the umask for the directory too, which is what `doctor`'s two checks
   * want: they are asking whether a dump *could* land here, and a check should
   * not be the thing that decides who else may read the answer.
   */
  mode?: number;
}

export async function probeWritable(
  dir: string,
  probeName: string,
  options: ProbeOptions = {},
): Promise<ProbeResult> {
  const ms = options.ms ?? PROBE_TIMEOUT_MS;
  // Independent checks (including nightly and hourly backup jobs) must not
  // mistake another probe for an unwritable directory. Exclusive creation
  // still protects an existing entry even if a name ever collides.
  const probe = join(dir, `${probeName}-${randomUUID()}`);
  const gaveUp = () =>
    new Error(
      `gave up after ${Math.max(0, ms) / 1000}s — a path the filesystem cannot answer for (under /proc, a stalled network mount, or a volume that is not there)`,
    );
  let timer: NodeJS.Timeout | undefined;
  const clock =
    ms <= 0
      ? // A budget of nothing is already spent, and saying so on a microtask is
        // the only way to mean it: `setTimeout(…, 0)` is a millisecond, which a
        // warm directory can beat, making a zero budget nondeterministic.
        Promise.reject(gaveUp())
      : new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(gaveUp()), ms);
        });
  /*
   * `Promise.race` only stops *waiting*; it cannot cancel the sequence below.
   * So a filesystem slow enough for the clock to answer first can still land
   * the `writeFile` afterwards, and leave a file in somebody's backup
   * directory that names nothing an operator has heard of. The removal is
   * therefore attempted twice, and neither attempt is awaited past the clock:
   * once as soon as the race fails, and once more whenever the sequence itself
   * settles — which may be seconds later, or never, and either way is not this
   * call's problem.
   *
   * **It removes only what this call wrote**. `mine` goes true
   * once the `writeFile` has *returned*, and false again once the probe's own
   * `rm` has taken the file away — so a failure that never wrote anything, an
   * EACCES on the file above all, leaves whatever is at that path alone: it
   * belongs to somebody else. The case where the clock answers *during* the
   * write is why there are two attempts: the first sees
   * `mine` false and does nothing, and the second runs when the sequence
   * settles and `mine` finally says what happened. The directories the walk
   * created go the same way, in reverse: `rmdir` refuses a directory that is
   * not empty, so it can only ever undo this call.
   */
  let mine = false;
  let answered = false;
  const created: string[] = [];
  const sweep = () => {
    if (!mine) return;
    mine = false;
    void (async () => {
      await rm(probe, { force: true }).catch(() => {});
    })();
  };
  const undoDirectories = () => {
    void (async () => {
      for (const made of [...created].reverse()) await rmdir(made).catch(() => {});
      created.length = 0;
    })();
  };
  const work = (async () => {
    await mkdirp(dir, options.mode, created, () => answered);
    if (answered) return;
    // An existing entry belongs to somebody else, even when it is writable
    // or points at a writable file. Never truncate it or follow its symlink.
    await writeFile(probe, 'ok', { flag: 'wx', mode: 0o600 });
    mine = true;
    await rm(probe, { force: true });
    mine = false;
  })();
  try {
    await Promise.race([work, clock]);
    return { ok: true };
  } catch (err) {
    answered = true;
    sweep();
    void work.then(
      () => {
        sweep();
        undoDirectories();
      },
      () => {
        sweep();
        undoDirectories();
      },
    );
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
