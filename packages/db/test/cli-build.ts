/**
 * Build `packages/cli/dist/bin.js` exactly once per run, however many suites
 * ask for it.
 *
 * Binary-driving suites run in concurrent Vitest projects and share the same
 * `dist/` trees. `tsc` truncates and rewrites each output file, so a build
 * during a suite's run could leave its subprocess importing a half-written
 * module. Serialising builds would still let one rewrite `dist/` under a
 * suite's running subprocesses.
 *
 * A build records a fingerprint of every workspace source file it compiled
 * from, and a later call whose fingerprint matches does nothing. The projects
 * share a global setup (`test/binary-setup.ts`), which builds once before any
 * suite starts.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { Dirent } from 'node:fs';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';

const ROOT = join(import.meta.dirname, '..', '..', '..');

/** The compiled entrypoint every CLI- and MCP-driving test spawns. */
export const CLI_BIN = join(ROOT, 'packages', 'cli', 'dist', 'bin.js');

const MARKER = join(ROOT, 'node_modules', '.cache', 'ocmgr', 'cli-build');

/**
 * Directories whose contents decide what `tsc` emits. Anything outside them
 * (docs, fixtures data, the deploy tree) cannot change the compiled binary.
 */
const SOURCE_ROOTS = ['apps', 'fixtures', 'packages'];
const SOURCE_FILES = ['package.json', 'pnpm-lock.yaml', 'tsconfig.base.json', 'tsconfig.json'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'coverage', '.turbo', 'screenshots']);

function walk(dir: string, out: string[]): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
}

/**
 * Size and mtime of every source file, hashed. Cheaper than reading them and
 * strictly more conservative than a timestamp comparison: a file that is
 * touched, edited or deleted all move the fingerprint.
 */
function fingerprint(): string {
  const files: string[] = [];
  for (const root of SOURCE_ROOTS) walk(join(ROOT, root), files);
  for (const file of SOURCE_FILES) files.push(join(ROOT, file));
  files.sort();
  const hash = createHash('sha256');
  for (const file of files) {
    try {
      const s = statSync(file);
      hash.update(`${relative(ROOT, file)}:${s.size}:${s.mtimeMs}\n`);
    } catch {
      // Raced with a delete; the next call will see the new shape.
      hash.update(`${relative(ROOT, file)}:gone\n`);
    }
  }
  return hash.digest('hex');
}

function readMarker(): string | null {
  try {
    return readFileSync(MARKER, 'utf8').trim();
  } catch {
    return null;
  }
}

/** Invalidate the old marker and capture the inputs before either build starts. */
export function beginCliBuild(want = fingerprint()): () => void {
  rmSync(MARKER, { force: true });
  return () => {
    if (!existsSync(CLI_BIN)) throw new Error(`build produced no ${CLI_BIN}`);
    if (fingerprint() !== want)
      throw new Error(
        'Sources changed while building the CLI. Rerun the tests to build from the new sources.',
      );
    mkdirSync(dirname(MARKER), { recursive: true });
    writeFileSync(MARKER, `${want}\n`);
  };
}

/**
 * Compile the CLI and everything it imports, unless an identical build is
 * already on disk. Returns the path to the binary.
 * Called only from global setup, before workers start.
 */
export function buildCli(): string {
  const want = fingerprint();
  if (existsSync(CLI_BIN) && readMarker() === want) return CLI_BIN;
  const recordBuild = beginCliBuild(want);
  const built = spawnSync('pnpm', ['-r', '--filter', '@ocmgr/cli...', 'build'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  if (built.status !== 0) {
    // Preserve the compiler's file and line in the thrown message: global
    // setup surfaces that message, and `Command failed: pnpm …` omits them.
    throw new Error(
      [
        "building the CLI failed. `pnpm -r --filter '@ocmgr/cli...' build` said:",
        (built.stdout ?? '').trimEnd(),
        (built.stderr ?? '').trimEnd(),
      ]
        .filter((part) => part !== '')
        .join('\n'),
    );
  }
  recordBuild();
  return CLI_BIN;
}
