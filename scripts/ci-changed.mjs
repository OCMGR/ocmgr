#!/usr/bin/env node
/**
 * Which test projects a change needs: the packages it touches, everything that
 * depends on them, and the repository's own checks.
 *
 *   node scripts/ci-changed.mjs                 # against the merge base with origin/main
 *   node scripts/ci-changed.mjs --base <ref>    # against another ref
 *   node scripts/ci-changed.mjs --json          # the selection as data
 *
 * `pnpm ci:local` (the `targeted` target) runs what this selects on a pull
 * request; the release train runs everything on main before a release
 * (ADR 0055). Selection is deliberately conservative, because a test it leaves
 * out is only caught by the next train:
 *
 * - A file inside a workspace package selects that package and, transitively,
 *   every package that depends on it, through `package.json` workspace
 *   dependencies or through a relative import of its files (a test helper such
 *   as `../../db/test/harness.js` is a dependency no manifest records).
 * - A file outside every package (`docs/`, `deploy/`, `scripts/`, `AGENTS.md`…)
 *   selects every package whose tests or configuration name that file, or one
 *   of its folders as a whole (`namesRootPath`), because those tests read it.
 *   A root test helper selects the packages that import it.
 * - A change to the toolchain itself (`FULL_FILES`, `FULL_PREFIXES`) selects
 *   every project. Only LIVE_TRIGGERS add the separate live run.
 * - `@ocmgr/repo`, the checks about the repository, always runs.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { touchesLive } from './ci-live.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** Files whose change can alter how every project builds or runs. */
export const FULL_FILES = new Set([
  '.nvmrc',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'tsconfig.base.json',
  'tsconfig.json',
  'vitest.config.ts',
  'scripts/ci-changed.mjs',
  'scripts/ci-local.mjs',
  'scripts/ci-lock.mjs',
  'scripts/ci-progress-reporter.mjs',
  'scripts/ci-resume.mjs',
  'scripts/ci-shards.json',
  'scripts/ci-shards.mjs',
  'test/binary-setup.ts',
  'test/global-setup.ts',
]);
export const FULL_PREFIXES = ['patches/'];

/** The project that checks the repository itself, and the folder its tests live in. */
export const REPO_PACKAGE = '@ocmgr/repo';
const REPO_DIR = 'test';

const SOURCE = /\.(?:[cm]?[jt]sx?)$/;
const SKIP = new Set(['node_modules', 'dist', 'coverage', '.turbo']);

/** Every workspace package: name, folder (relative, `/`-separated) and workspace dependencies. */
export function workspacePackages(root = ROOT) {
  const globs = (
    readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8').match(
      /^packages:\n((?:\s+-\s+.+\n)+)/m,
    )?.[1] ?? ''
  )
    .split('\n')
    .map((line) => line.replace(/^\s+-\s+/, '').trim())
    .filter(Boolean);
  const dirs = globs.flatMap((glob) => {
    if (!glob.endsWith('/*')) return [glob];
    const parent = glob.slice(0, -2);
    if (!existsSync(join(root, parent))) return [];
    return readdirSync(join(root, parent), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => `${parent}/${e.name}`);
  });
  const packages = [];
  for (const dir of dirs) {
    const file = join(root, dir, 'package.json');
    if (!existsSync(file)) continue;
    const manifest = JSON.parse(readFileSync(file, 'utf8'));
    const deps = new Set();
    for (const field of [
      'dependencies',
      'devDependencies',
      'peerDependencies',
      'optionalDependencies',
    ])
      for (const [name, range] of Object.entries(manifest[field] ?? {}))
        if (String(range).startsWith('workspace:')) deps.add(name);
    packages.push({ name: manifest.name, dir, deps: [...deps] });
  }
  return packages;
}

function sourceFiles(root, dir) {
  const out = [];
  const walk = (rel) => {
    let entries;
    try {
      entries = readdirSync(join(root, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (SKIP.has(e.name) || e.name.startsWith('.')) continue;
      const path = `${rel}/${e.name}`;
      if (e.isDirectory()) walk(path);
      else if (SOURCE.test(e.name)) out.push(path);
    }
  };
  walk(dir);
  return out;
}

/**
 * What each package's own files reach outside it: other packages and root test
 * helpers, through a relative import or path, and the text root paths are
 * looked for in. Read once per run.
 */
export function packageReferences(packages, root = ROOT) {
  const owners = [...packages, { name: REPO_PACKAGE, dir: REPO_DIR }].sort(
    (a, b) => b.dir.length - a.dir.length,
  );
  const ownerOf = (path) =>
    owners.find((p) => path === p.dir || path.startsWith(`${p.dir}/`))?.name;
  const refs = new Map();
  for (const pkg of [...packages, { name: REPO_PACKAGE, dir: REPO_DIR }]) {
    const packagesUsed = new Set();
    const repoFiles = new Set();
    let text = '';
    for (const file of sourceFiles(root, pkg.dir)) {
      const source = readFileSync(join(root, file), 'utf8');
      // Root paths count only where a test or a config names them, outside a
      // comment: a link in a source file's doc comment reads nothing.
      if (!file.slice(pkg.dir.length + 1).startsWith('src/'))
        text += `${source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')}\n`;
      for (const m of source.matchAll(/['"`](\.\.?\/[^'"`\s$]*)['"`]/g)) {
        const target = relative(root, resolve(root, dirname(file), m[1]))
          .split(sep)
          .join('/');
        if (target.startsWith('..')) continue;
        const owner = ownerOf(target);
        if (!owner || owner === pkg.name) continue;
        // A root test helper is a file, not a package: importing
        // test/binary-setup.ts does not make a package depend on every check.
        if (owner === REPO_PACKAGE) repoFiles.add(stem(target));
        else packagesUsed.add(owner);
      }
    }
    refs.set(pkg.name, { packages: packagesUsed, repoFiles, text });
  }
  return refs;
}

/** `test/workspace.js` and `test/workspace.ts` are one module. */
const stem = (path) => path.replace(/\.(?:[cm]?[jt]sx?)$/, '');

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Does this text read a root path? Tests name the files they read in a few
 * shapes, and this looks for those rather than for the bare words, which are
 * ordinary English (`'docs'` is also a repository name in a fixture):
 *
 * - the file with its folder: `'../../docs/api.md'`, `${ROOT}/docs/api.md`;
 * - the file name alone, where the folder is also named: `join(ROOT, 'docs',
 *   'api.md')`;
 * - a folder it is in, as a path a test would list or glob: `join(ROOT,
 *   'docs')`, `'../../../docs'`, `'docs/decisions'`, `'docs/**'`.
 *
 * A test naming only another file in the same folder does not count.
 */
export function namesRootPath(text, path) {
  const parts = path.split('/');
  const q = `['"\`]`;
  const base = escapeRegExp(parts.at(-1));
  if (parts.length === 1) return new RegExp(`(?:${q}|/)${base}${q}`).test(text);
  const parent = escapeRegExp(parts.at(-2));
  if (new RegExp(`(?:${q}|/)${parent}/${base}${q}`).test(text)) return true;
  if (
    new RegExp(`${q}${base}${q}`).test(text) &&
    new RegExp(`(?:${q}|/)${parent}(?:${q}|/)`).test(text)
  )
    return true;
  // A folder at the root is a path only where it is joined to one.
  const anchor = `(?:\\.\\./|\\}/|(?:root|ROOT|Root|repo|REPO)\\w*\\s*,\\s*${q})`;
  if (new RegExp(`${anchor}${escapeRegExp(parts[0])}(?:/?${q}|/\\*)`).test(text)) return true;
  if (new RegExp(`${q}${escapeRegExp(parts[0])}/\\*`).test(text)) return true;
  for (let i = 2; i < parts.length; i++) {
    const dir = escapeRegExp(parts.slice(0, i).join('/'));
    if (new RegExp(`(?:${q}|/)${dir}(?:/?${q}|/\\*)`).test(text)) return true;
  }
  return false;
}

/**
 * The selection for a list of changed paths. Pure apart from what it is given,
 * so it can be tested without git.
 *
 * @param {object} input
 * @param {string[]} input.changed       paths relative to the repository root
 * @param {{name:string, dir:string, deps:string[]}[]} input.packages
 * @param {string[]} input.projects      every vitest project name (scripts/ci-shards.json)
 * @param {Map<string,{packages:Set<string>, repoFiles:Set<string>, text:string}>} input.references
 */
export function select({ changed, packages, projects, references }) {
  const byDir = [...packages, { name: REPO_PACKAGE, dir: REPO_DIR }].sort(
    (a, b) => b.dir.length - a.dir.length,
  );
  const projectPackage = (project) => project.replace(/ \([^)]*\)$/, '');
  const liveBecause = touchesLive(changed);
  const zapier = changed.some((path) => path.startsWith('deploy/zapier/'));
  const fullBecause = changed.find(
    (path) => FULL_FILES.has(path) || FULL_PREFIXES.some((prefix) => path.startsWith(prefix)),
  );
  if (fullBecause)
    return {
      full: true,
      reason: `${fullBecause} changed`,
      changed,
      packages: [...new Set(projects.map(projectPackage))].sort(),
      projects: [...projects],
      zapier,
      live: liveBecause !== null,
      liveBecause,
    };

  const direct = new Set();
  const reasons = new Map();
  const add = (name, why) => {
    if (direct.has(name)) return;
    direct.add(name);
    reasons.set(name, why);
  };
  for (const path of changed) {
    const owner = byDir.find((p) => path === p.dir || path.startsWith(`${p.dir}/`));
    if (owner) {
      add(owner.name, path);
      // A root test helper also selects the packages that import it.
      if (owner.name === REPO_PACKAGE)
        for (const [name, ref] of references) if (ref.repoFiles.has(stem(path))) add(name, path);
      continue;
    }
    // Outside every package: whoever names the file, or a folder it is in, reads it.
    for (const [name, ref] of references) if (namesRootPath(ref.text, path)) add(name, path);
  }

  // Dependents, transitively: a manifest dependency or a relative import.
  const dependents = new Map();
  const edge = (from, to) => {
    if (!dependents.has(from)) dependents.set(from, new Set());
    dependents.get(from).add(to);
  };
  for (const pkg of packages) for (const dep of pkg.deps) edge(dep, pkg.name);
  for (const [name, ref] of references) for (const used of ref.packages) edge(used, name);
  const selected = new Set(direct);
  const queue = [...direct];
  while (queue.length) {
    const name = queue.shift();
    for (const next of dependents.get(name) ?? [])
      if (!selected.has(next)) {
        selected.add(next);
        reasons.set(next, `depends on ${name}`);
        // The repository's checks read every package, so they depend on all
        // of them; a package that imports one root test helper does not
        // thereby depend on everything those checks read.
        if (next !== REPO_PACKAGE) queue.push(next);
      }
  }
  selected.add(REPO_PACKAGE);
  return {
    full: false,
    reason: changed.length ? `${changed.length} changed file(s)` : 'no changes',
    changed,
    packages: [...selected].sort(),
    because: Object.fromEntries([...reasons].sort(([a], [b]) => a.localeCompare(b))),
    projects: projects.filter((project) => selected.has(projectPackage(project))),
    zapier,
    live: liveBecause !== null,
    liveBecause,
  };
}

/** Paths changed between the merge base of `base` and HEAD. */
export function changedFiles(base = 'origin/main', root = ROOT) {
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr.trim()}`);
    return r.stdout.trim();
  };
  const mergeBase = git(['merge-base', base, 'HEAD']);
  const files = new Set(
    git(['diff', '--name-only', '--no-renames', mergeBase, 'HEAD']).split('\n').filter(Boolean),
  );
  return { mergeBase, files: [...files].sort() };
}

/** Everything `select` needs, read from this checkout. */
export function selectChanged({ base = 'origin/main', root = ROOT } = {}) {
  const { mergeBase, files } = changedFiles(base, root);
  const packages = workspacePackages(root);
  const shards = JSON.parse(readFileSync(join(root, 'scripts/ci-shards.json'), 'utf8'));
  const projects = Object.values(shards).flat();
  return {
    base,
    mergeBase,
    ...select({
      changed: files,
      packages,
      projects,
      references: packageReferences(packages, root),
    }),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  let base = 'origin/main';
  let json = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json') json = true;
    else if (args[i] === '--base' && args[i + 1]) base = args[++i];
    else {
      console.error(`ci-changed: unknown option ${args[i]} (options: --base <ref>, --json)`);
      process.exit(2);
    }
  }
  const selection = selectChanged({ base });
  if (json) console.log(JSON.stringify(selection, null, 2));
  else {
    console.log(
      `against ${base} (merge base ${selection.mergeBase.slice(0, 8)}): ${selection.reason}`,
    );
    console.log(
      selection.full
        ? 'runs every project'
        : `runs ${selection.projects.length} of ${Object.values(JSON.parse(readFileSync(join(ROOT, 'scripts/ci-shards.json'), 'utf8'))).flat().length} projects:`,
    );
    for (const project of selection.projects) console.log(`  ${project}`);
    if (selection.zapier) console.log('  and the Zapier app contract');
    console.log(
      selection.live
        ? `  and the live host-reporting suites (${selection.liveBecause} changed)`
        : '  live host-reporting suites not selected',
    );
  }
}
