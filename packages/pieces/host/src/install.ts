import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import type { PieceMapping } from './catalogue.js';
import { pieceInstallManifest, reviewedPieceLock, validateReviewedLock } from './lockfile.js';
export interface InstalledPiece {
  name: string;
  version: string;
  integrity: string;
  licence: string;
  treeHash: string;
  installedAt: string;
  directory: string;
  /**
   * Every package the install actually put on disk, the piece included, with the
   * licence each was admitted under.
   *
   * A piece may carry runtime dependencies (ADR 0028 amendment), so the pin
   * alone does not say what is installed. Recorded rather than re-walked
   * because it is what `ocmgr pieces list` and a licence audit
   * want, and because re-checking a recorded licence on load is what makes a
   * *tightened* allow-list invalidate an install that predates it.
   */
  packages?: InstalledPackage[];
}

export interface InstalledPackage {
  name: string;
  version: string;
  licence: string;
}
export const pieceDirectory = (root: string, m: PieceMapping) =>
  join(resolve(root), `${basename(m.piece.name)}@${m.piece.version}`);
export const dataPiecesDir = (env: NodeJS.ProcessEnv = process.env) =>
  join(env.OCMGR_DATA_DIR ?? '/data', 'pieces');
export function pieceRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  return env.OCMGR_PIECES_IMAGE_ONLY === '1' || env.OCMGR_HOSTED === '1'
    ? ['/app/pieces']
    : [dataPiecesDir(env), '/app/pieces'];
}
const allowed = new Set(['MIT', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC']);
export function pieceLicence(manifest: { license?: string }, mapping: PieceMapping): string {
  const value = manifest.license ?? mapping.piece.licence_override?.licence;
  if (!value || !allowed.has(value)) throw new Error('Piece licence is not approved');
  return value;
}

/**
 * Whether two SPDX strings name the same licence.
 *
 * String equality, plus the one alias SPDX itself deprecated: `<id>+` was
 * replaced by `<id>-or-later`, and npm is full of both — `openpgp@6.3.0`
 * declares `LGPL-3.0+` where a reviewer writing the identifier out today writes
 * `LGPL-3.0-or-later`. Refusing that pair refuses the piece for a spelling,
 * which is the opposite of what the check is for.
 *
 * Deliberately *only* that alias, and case-insensitively as SPDX says
 * identifiers compare. `LGPL-3.0-only` still differs from `LGPL-3.0-or-later`,
 * because they are different grants, and `MIT` over a GPL declaration still
 * fails, which is the case the rule exists for.
 */
export function sameLicence(declared: string, recorded: string): boolean {
  const normalise = (value: string) => value.trim().replace(/\+$/, '-or-later').toLowerCase();
  return normalise(declared) === normalise(recorded);
}

/**
 * The same gate, for a package the piece depended on rather than the piece.
 *
 * Reviewed dependencies are allowed (ADR 0028 amendment). The licence gate
 * is what "reviewed" means: an installed package whose own
 * `license` field is in the allow-list passes, and anything else — a missing
 * field, a copyleft licence, a string nobody has read — is refused unless the
 * mapping's `licence_override.dependencies` names it, with its *actual* SPDX
 * identifier and a reason. Writing `MIT` over an LGPL dependency in a file
 * meant to make a licence audit right is how one gets a wrong answer, so the
 * override records the licence rather than replacing it.
 */
export function dependencyLicence(
  manifest: { name?: string; license?: string },
  mapping: PieceMapping,
): string {
  const named = mapping.piece.licence_override?.dependencies?.[manifest.name ?? ''];
  if (named !== undefined) {
    if (manifest.license !== undefined && !sameLicence(manifest.license, named.licence))
      throw new Error(
        `Piece dependency licence override disagrees with ${manifest.name}: the package declares ` +
          `${manifest.license} and the mapping records ${named.licence}. The override records the ` +
          'actual licence rather than replacing it (ADR 0028), so correct the mapping.',
      );
    return named.licence;
  }
  const value = manifest.license;
  if (!value || !allowed.has(value)) {
    throw new Error(
      `Piece dependency licence is not approved: ${manifest.name ?? 'an unnamed package'} is ` +
        `${value ?? 'missing a licence field'}. Review it and name it in the mapping’s ` +
        '`licence_override.dependencies` with a reason, or pin a release without it.',
    );
  }
  return value;
}

/**
 * Every package under `node_modules`, nested ones included, with its licence —
 * refusing the whole install at the first one nobody has reviewed.
 *
 * The walk is the tree rather than the manifest's `dependencies` object because
 * that object is the piece's *declarations*, and what ships is what npm
 * resolved: a transitive dependency is code in the sandbox exactly as a direct
 * one is.
 */
export async function treeLicences(
  dir: string,
  mapping: PieceMapping,
): Promise<InstalledPackage[]> {
  const out: InstalledPackage[] = [];
  async function walk(modules: string, optional = false) {
    let entries: string[];
    try {
      entries = (await readdir(modules)).sort();
    } catch (err) {
      if (optional && (err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw new Error('Piece dependency tree is unreadable', { cause: err });
    }
    for (const entry of entries) {
      if (entry === '.bin' || entry.startsWith('.')) continue;
      const path = join(modules, entry);
      if (entry.startsWith('@')) {
        await walk(path);
        continue;
      }
      let manifest: { name?: string; version?: string; license?: string };
      try {
        manifest = JSON.parse(await readFile(join(path, 'package.json'), 'utf8'));
      } catch {
        throw new Error(`Piece dependency manifest is missing or invalid: ${entry}`);
      }
      const name = manifest.name ?? entry;
      out.push({
        name,
        version: manifest.version ?? '0.0.0',
        licence:
          name === mapping.piece.name
            ? pieceLicence(manifest, mapping)
            : dependencyLicence({ ...manifest, name }, mapping),
      });
      await walk(join(path, 'node_modules'), true);
    }
  }
  await walk(join(dir, 'node_modules'));
  return out;
}
/** Test hook: how many full content digests this process has computed. */
export const pieceHashStats = { digests: 0 };
/**
 * SHA-256 over the *installed tree*, not over the piece package.
 *
 * The catalogue's `integrity` pins the piece's own published archive and says
 * nothing about runtime dependencies such as `pg-format` or `openpgp` beside
 * it (ADR 0028 amendment). The receipt's digest must cover the whole install
 * prefix to detect changes to dependency bytes, including the lockfile whose
 * registry integrity entries cover every package.
 */
async function treeHash(dir: string): Promise<string> {
  pieceHashStats.digests += 1;
  const hash = createHash('sha256');
  async function walk(path: string, relative: string) {
    for (const entry of (await readdir(path)).sort()) {
      if (entry === '.ocmgr-piece.json' && relative === '') continue;
      const next = join(path, entry),
        rel = `${relative}/${entry}`,
        stat = await lstat(next);
      if (stat.isSymbolicLink()) throw new Error('Piece installation contains a symlink');
      hash.update(`${rel}\0`);
      if (stat.isDirectory()) await walk(next, rel);
      else if (stat.isFile()) hash.update(await readFile(next));
      else throw new Error('Invalid piece file');
    }
  }
  await walk(dir, '');
  return hash.digest('hex');
}
/**
 * The same walk, reading no file contents: name, size, mtime, inode and mode of
 * every entry, the receipt included.
 *
 * `inspectInstalled` runs on every backfill page, every poll and every webhook
 * delivery. ADR 0028 defines the receipt as a consistency check, not an
 * authentication anchor against a writer who can also rewrite it. This stat
 * digest keys the cached content digest, avoiding a full bundle read on the
 * worker's event loop for every call. A changed file forces a full read.
 */
async function statDigest(dir: string): Promise<string> {
  const hash = createHash('sha256');
  async function walk(path: string, relative: string) {
    for (const entry of (await readdir(path)).sort()) {
      const next = join(path, entry),
        rel = `${relative}/${entry}`,
        stat = await lstat(next);
      if (stat.isSymbolicLink()) throw new Error('Piece installation contains a symlink');
      hash.update(`${rel}\0${stat.mode}\0${stat.size}\0${stat.mtimeMs}\0${stat.ino}\0`);
      if (stat.isDirectory()) await walk(next, rel);
      else if (!stat.isFile()) throw new Error('Invalid piece file');
    }
  }
  await walk(dir, '');
  return hash.digest('hex');
}
/** Per-process, per-directory: the content digest a stat digest last stood for. */
const inspected = new Map<string, { stats: string; treeHash: string }>();
/** Forget a directory's cached digest — on install, on removal, on a mismatch. */
export function forgetPieceInspection(dir?: string): void {
  if (dir === undefined) inspected.clear();
  else inspected.delete(dir);
}
async function verifiedTreeHash(dir: string): Promise<string> {
  const stats = await statDigest(dir);
  const cached = inspected.get(dir);
  if (cached?.stats === stats) return cached.treeHash;
  const digest = await treeHash(dir);
  inspected.set(dir, { stats, treeHash: digest });
  return digest;
}
/** Whether a recorded package would still pass the gate it was admitted under. */
function stillApproved(p: InstalledPackage, mapping: PieceMapping): boolean {
  try {
    return dependencyLicence({ name: p.name, license: p.licence }, mapping) === p.licence;
  } catch {
    return false;
  }
}

export async function inspectInstalled(
  root: string,
  mapping: PieceMapping,
): Promise<InstalledPiece> {
  const dir = pieceDirectory(root, mapping);
  const saved = JSON.parse(
    await readFile(join(dir, '.ocmgr-piece.json'), 'utf8'),
  ) as InstalledPiece;
  const manifest = JSON.parse(
    await readFile(join(dir, 'node_modules', mapping.piece.name, 'package.json'), 'utf8'),
  ) as { name: string; version: string; license?: string };
  let lock: { packages?: Record<string, { integrity?: string }> } | undefined;
  let reviewedLockMatches = false;
  try {
    const installedLock = await readFile(join(dir, 'package-lock.json'), 'utf8');
    lock = JSON.parse(installedLock);
    const reviewed = await reviewedPieceLock(mapping);
    if (reviewed !== undefined) {
      validateReviewedLock(lock, mapping);
      reviewedLockMatches = installedLock === reviewed;
    }
  } catch {
    // Missing, malformed and unreviewed locks all use the integrity failure below.
  }
  const unlocked = process.env.OCMGR_PIECES_UNLOCKED === '1';
  if (!reviewedLockMatches && unlocked)
    process.stderr.write(
      `WARNING: OCMGR_PIECES_UNLOCKED=1: executing ${mapping.piece.name}@${mapping.piece.version} without a matching reviewed dependency lockfile\n`,
    );
  if (
    (!reviewedLockMatches && !unlocked) ||
    saved.name !== mapping.piece.name ||
    saved.version !== mapping.piece.version ||
    manifest.name !== saved.name ||
    manifest.version !== saved.version ||
    saved.integrity !== mapping.piece.integrity ||
    (lock !== undefined &&
      lock.packages?.[`node_modules/${saved.name}`]?.integrity !== saved.integrity) ||
    saved.treeHash !== (await verifiedTreeHash(dir)) ||
    saved.licence !== pieceLicence(manifest, mapping) ||
    /*
     * An allow-list that has tightened since the install invalidates it.
     *
     * Read off the receipt rather than re-walked: the tree digest above already
     * covers every dependency's `package.json`, so a licence field that changed
     * on disk is a changed `treeHash`, and this call runs on every backfill page.
     */
    !(saved.packages ?? []).every((p) => stillApproved(p, mapping))
  ) {
    // A failed check is never a cached answer: the next call reads the bytes.
    forgetPieceInspection(dir);
    throw new Error('Piece installation integrity check failed');
  }
  return { ...saved, directory: dir };
}
/** Keep only the failure code and how npm stopped. Its output can contain credentials. */
export class PieceInstallError extends Error {
  constructor(
    mappingId: string,
    readonly npmCode: string | undefined,
    readonly reason?: 'missing' | 'timeout' | NodeJS.Signals,
  ) {
    super(
      npmCode === undefined
        ? `npm could not install ${mappingId}`
        : `npm could not install ${mappingId} (${npmCode})`,
    );
    this.name = 'PieceInstallError';
  }
}

export class PieceNotInstalledError extends Error {
  constructor(mappingId: string) {
    super(`Piece is not installed at its reviewed pin; run ocmgr pieces install ${mappingId}`);
    this.name = 'PieceNotInstalledError';
  }
}

export async function locatePiece(
  mapping: PieceMapping,
  roots = pieceRoots(),
): Promise<{ root: string; installed: InstalledPiece }> {
  for (const root of roots) {
    try {
      await access(pieceDirectory(root, mapping));
    } catch {
      continue;
    }
    return { root, installed: await inspectInstalled(root, mapping) };
  }
  throw new PieceNotInstalledError(mapping.id);
}

const CERTIFICATE_CODES = new Set([
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
]);

export async function installPiece(
  root: string,
  mapping: PieceMapping,
  options: { hosted?: boolean; tarball?: string; npm?: string } = {},
): Promise<InstalledPiece> {
  if (options.hosted) throw new Error('Hosted installations use only image-shipped pieces');
  const reviewed = await reviewedPieceLock(mapping);
  if (reviewed !== undefined && options.tarball)
    throw new Error('A reviewed lockfile cannot be overridden by a tarball');
  const target = pieceDirectory(root, mapping);
  forgetPieceInspection(target);
  await mkdir(root, { recursive: true });
  let exists = true;
  try {
    await access(target);
  } catch {
    exists = false;
  }
  if (exists) {
    if (
      reviewed !== undefined &&
      (await readFile(join(target, 'package-lock.json'), 'utf8')) !== reviewed
    )
      throw new Error('Installed dependency lockfile differs from the reviewed catalogue lock');
    return inspectInstalled(root, mapping);
  }
  const temp = await realpath(await mkdtemp(join(await realpath(root), '.install-')));
  const npmHome = await mkdtemp(join(tmpdir(), 'ocmgr-npm-'));
  try {
    await writeFile(
      join(temp, 'package.json'),
      JSON.stringify(
        reviewed === undefined
          ? { private: true, name: 'ocmgr-piece-install', version: '1.0.0' }
          : pieceInstallManifest(mapping),
      ),
    );
    if (reviewed !== undefined) await writeFile(join(temp, 'package-lock.json'), reviewed);
    await writeFile(join(npmHome, 'global.npmrc'), '');
    const args = [
      reviewed === undefined ? 'install' : 'ci',
      '--prefix',
      temp,
      '--omit=dev',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--package-lock=true',
      '--bin-links=false',
      '--userconfig=/dev/null',
      `--globalconfig=${join(npmHome, 'global.npmrc')}`,
      '--registry=https://registry.npmjs.org',
      ...(reviewed === undefined
        ? [options.tarball ?? `${mapping.piece.name}@${mapping.piece.version}`]
        : []),
    ];
    await new Promise<void>((res, rej) => {
      const child = spawn(options.npm ?? 'npm', args, {
        cwd: temp,
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: npmHome },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let npmCode: string | undefined;
      let line: string | undefined = '';
      function readStderr(chunk: string) {
        for (let start = 0; start < chunk.length && npmCode === undefined; ) {
          const end = chunk.indexOf('\n', start);
          const stop = end === -1 ? chunk.length : end;
          // Discard an overlong line through its newline, including any code-like suffix.
          if (line !== undefined)
            line = line.length + stop - start <= 64 ? line + chunk.slice(start, stop) : undefined;
          if (end === -1) return;
          if (line !== undefined) {
            const code = /^npm (?:error|ERR!) code ([A-Z][A-Z0-9_]{1,39})\r?$/.exec(line)?.[1];
            if (code && (code.startsWith('E') || CERTIFICATE_CODES.has(code))) npmCode = code;
          }
          line = '';
          start = end + 1;
        }
      }
      child.stderr.setEncoding('utf8').on('data', readStderr);
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, 300000);
      child.once('error', (error: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        rej(
          new PieceInstallError(
            mapping.id,
            error.code,
            error.code === 'ENOENT' ? 'missing' : undefined,
          ),
        );
      });
      child.once('close', (code, signal) => {
        clearTimeout(timer);
        readStderr('\n');
        if (code === 0) res();
        else
          rej(
            new PieceInstallError(
              mapping.id,
              npmCode,
              timedOut ? 'timeout' : (signal ?? undefined),
            ),
          );
      });
    });
    if (
      reviewed !== undefined &&
      (await readFile(join(temp, 'package-lock.json'), 'utf8')) !== reviewed
    )
      throw new Error('npm changed the reviewed dependency lockfile');
    const manifest = JSON.parse(
      await readFile(join(temp, 'node_modules', mapping.piece.name, 'package.json'), 'utf8'),
    ) as { name: string; version: string; license?: string };
    if (manifest.name !== mapping.piece.name || manifest.version !== mapping.piece.version)
      throw new Error('Piece pin mismatch');
    /*
     * Runtime dependencies are allowed and reviewed (ADR 0028 amendment).
     * The isolation boundary is the sandbox: a restricted child with no database
     * URL, no vault key, no child processes and write access to one temporary
     * directory. That boundary does not get weaker per package. Dependencies
     * change the licence surface and the bytes on disk, so both are checked
     * over the whole tree rather than over the piece.
     */
    const packages = await treeLicences(temp, mapping);
    const lock = JSON.parse(await readFile(join(temp, 'package-lock.json'), 'utf8')) as {
      packages: Record<string, { integrity?: string }>;
    };
    if (lock.packages[`node_modules/${mapping.piece.name}`]?.integrity !== mapping.piece.integrity)
      throw new Error(
        `Piece registry integrity mismatch: ${String(lock.packages[`node_modules/${mapping.piece.name}`]?.integrity)}`,
      );
    await writeFile(
      join(temp, 'ACTIVEPIECES-LICENSE'),
      await readFile(new URL('../ACTIVEPIECES-LICENSE', import.meta.url)),
    );
    const installed: InstalledPiece = {
      name: manifest.name,
      version: manifest.version,
      integrity: mapping.piece.integrity,
      licence: pieceLicence(manifest, mapping),
      treeHash: await treeHash(temp),
      installedAt: new Date().toISOString(),
      directory: target,
      packages,
    };
    await writeFile(join(temp, '.ocmgr-piece.json'), JSON.stringify(installed));
    await rename(temp, target);
    return await inspectInstalled(root, mapping);
  } finally {
    await rm(temp, { recursive: true, force: true });
    await rm(npmHome, { recursive: true, force: true });
  }
}
export async function removePiece(root: string, mapping: PieceMapping): Promise<void> {
  await inspectInstalled(root, mapping);
  await rm(pieceDirectory(root, mapping), { recursive: true });
  forgetPieceInspection(pieceDirectory(root, mapping));
}
