/** Pin the private deployment inputs before any deployment code runs. */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

function git(dir, args) {
  const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`ocmgr-internal: git ${args[0]} failed`);
  return result.stdout.trim();
}

export function internalDirectory(publicRoot) {
  if (process.env.OCMGR_INTERNAL_DIR) return resolve(process.env.OCMGR_INTERNAL_DIR);
  const common = git(publicRoot, ['rev-parse', '--git-common-dir']);
  return join(dirname(resolve(publicRoot, common)), 'internal');
}

/** Approved means a committed revision reachable from freshly fetched origin/main. */
export function approvedInternal(dir, retained) {
  if (!existsSync(dir))
    throw new Error(
      `missing ocmgr-internal checkout at ${dir}; clone it or set OCMGR_INTERNAL_DIR`,
    );
  if (realpathSync(git(dir, ['rev-parse', '--show-toplevel'])) !== realpathSync(dir))
    throw new Error('ocmgr-internal must be its own git checkout');
  if (!retained && git(dir, ['status', '--porcelain']) !== '')
    throw new Error('the ocmgr-internal working tree is dirty');
  git(dir, ['fetch', '-q', 'origin', 'main']);
  const sha = retained ?? git(dir, ['rev-parse', 'HEAD']);
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error('invalid retained internal SHA');
  git(dir, ['cat-file', '-e', `${sha}:scripts/release-local.mjs`]);
  const approved = spawnSync('git', ['merge-base', '--is-ancestor', sha, 'origin/main'], {
    cwd: dir,
    stdio: 'ignore',
  });
  if (approved.status !== 0) throw new Error('ocmgr-internal revision is not on origin/main');
  return sha;
}

export function runInternal({ publicRoot, internalDir, internalSha, args = [] }) {
  const snapshot = realpathSync(mkdtempSync(join(tmpdir(), 'ocmgr-internal-release-')));
  try {
    const archive = join(snapshot, 'internal.tar');
    git(internalDir, ['archive', '--format=tar', `--output=${archive}`, internalSha]);
    const extracted = spawnSync('tar', ['-xf', archive, '-C', snapshot], { stdio: 'ignore' });
    if (extracted.status !== 0) throw new Error('cannot extract internal deployment revision');
    rmSync(archive);
    if (existsSync(join(publicRoot, 'node_modules')))
      symlinkSync(join(publicRoot, 'node_modules'), join(snapshot, 'node_modules'), 'dir');
    console.log(`release:local: ocmgr-internal ${internalSha}`);
    return (
      spawnSync(process.execPath, [join(snapshot, 'scripts/release-local.mjs'), ...args], {
        cwd: publicRoot,
        stdio: 'inherit',
        env: {
          ...process.env,
          OCMGR_PUBLIC_DIR: publicRoot,
          OCMGR_INTERNAL_SHA: internalSha,
          OCMGR_INTERNAL_SNAPSHOT: snapshot,
        },
      }).status ?? 2
    );
  } finally {
    rmSync(snapshot, { recursive: true, force: true });
  }
}

function readRecord(file) {
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, 'utf8'));
}
function writeRecord(file, record) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(record));
  renameSync(`${file}.tmp`, file);
}

/** Transition for an already-loaded train driver, and manual private deploys. */
export function forwardRelease(publicRoot, args = []) {
  publicRoot = resolve(publicRoot);
  const candidate = git(publicRoot, ['rev-parse', 'HEAD']);
  const file = `${process.env.OCMGR_TRAIN_DIR || publicRoot}.candidate.json`;
  const record = readRecord(file);
  // The previous driver rewrites its record without unknown fields on retry.
  // Keep the pair beside it as well, until deployment succeeds.
  const pinFile = `${file}.internal.json`;
  const pin = readRecord(pinFile);
  const retained =
    record?.candidate === candidate && record.internalSha
      ? record.internalSha
      : pin?.candidate === candidate
        ? pin.internalSha
        : undefined;
  const internalDir = internalDirectory(publicRoot);
  const internalSha = approvedInternal(internalDir, retained);
  writeRecord(pinFile, { candidate, internalSha });
  if (record?.candidate === candidate) writeRecord(file, { ...record, internalSha });
  const status = runInternal({ publicRoot, internalDir, internalSha, args });
  if (status === 0) rmSync(pinFile, { force: true });
  return status;
}
