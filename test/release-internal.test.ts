import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { approvedInternal } from '../scripts/release-internal.mjs';
import { ROOT } from './workspace.js';

function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'internal-pin-')));
  const pub = join(dir, 'public');
  const internal = join(pub, 'internal');
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  for (const repo of [pub, internal]) {
    mkdirSync(join(repo, 'scripts'), { recursive: true });
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.name', 'Test');
    git(repo, 'config', 'user.email', 'test@example.invalid');
    git(repo, 'config', 'commit.gpgsign', 'false');
    git(repo, 'config', 'core.hooksPath', '/dev/null');
  }
  writeFileSync(join(pub, '.gitignore'), 'internal/\n');
  for (const file of ['release-local.mjs', 'release-internal.mjs'])
    copyFileSync(join(ROOT, 'scripts', file), join(pub, 'scripts', file));
  writeFileSync(
    join(internal, 'scripts/release-local.mjs'),
    `
import { writeFileSync, readFileSync } from 'node:fs';
writeFileSync(process.env.PROBE, JSON.stringify({ publicRoot: process.env.OCMGR_PUBLIC_DIR, sha: process.env.OCMGR_INTERNAL_SHA, config: readFileSync(new URL('../config', import.meta.url), 'utf8'), args: process.argv.slice(2) }));
process.exitCode = Number(process.env.FAIL_DEPLOY || 0);
`,
  );
  writeFileSync(join(internal, 'config'), 'approved');
  for (const repo of [pub, internal]) {
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'initial');
  }
  const remote = join(dir, 'remote.git');
  git(internal, 'clone', '--bare', '-q', internal, remote);
  git(internal, 'remote', 'add', 'origin', remote);
  const sha = git(internal, 'rev-parse', 'HEAD');
  const candidate = git(pub, 'rev-parse', 'HEAD');
  const state = `${pub}.candidate.json`;
  writeFileSync(state, JSON.stringify({ candidate, publicationComplete: true }));
  const run = (fail = false) =>
    spawnSync(
      process.execPath,
      ['scripts/release-local.mjs', '--public-url', 'https://example.invalid'],
      {
        cwd: pub,
        encoding: 'utf8',
        env: {
          ...process.env,
          OCMGR_INTERNAL_DIR: internal,
          OCMGR_TRAIN_DIR: pub,
          PROBE: join(dir, 'probe'),
          FAIL_DEPLOY: fail ? '1' : '0',
        },
      },
    );
  return { dir, pub, internal, git, sha, candidate, state, run };
}

it('forwards the old driver invocation to the tested public checkout and retains its internal revision on retry', () => {
  const f = fixture();
  try {
    const first = f.run(true);
    expect(first.status, first.stderr).toBe(1);
    expect(JSON.parse(readFileSync(f.state, 'utf8'))).toMatchObject({
      candidate: f.candidate,
      internalSha: f.sha,
    });
    writeFileSync(
      join(f.internal, 'scripts/release-local.mjs'),
      "throw new Error('new unselected deployer');",
    );
    writeFileSync(join(f.internal, 'config'), 'later');
    f.git(f.internal, 'add', '.');
    f.git(f.internal, 'commit', '-qm', 'later internal revision');
    f.git(f.internal, 'push', '-q', 'origin', 'main');
    // The installed old driver drops unknown fields when rebuilding this record.
    writeFileSync(f.state, JSON.stringify({ candidate: f.candidate, publicationComplete: true }));
    const retry = f.run();
    expect(retry.status, retry.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(f.dir, 'probe'), 'utf8'))).toEqual({
      publicRoot: f.pub,
      sha: f.sha,
      config: 'approved',
      args: ['--public-url', 'https://example.invalid'],
    });
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

it('rejects an unapproved internal HEAD and a dirty checkout before running code', () => {
  const f = fixture();
  try {
    writeFileSync(join(f.internal, 'config'), 'dirty');
    expect(() => approvedInternal(f.internal)).toThrow('dirty');
    f.git(f.internal, 'add', '.');
    f.git(f.internal, 'commit', '-qm', 'not on origin main');
    expect(() => approvedInternal(f.internal)).toThrow('not on origin/main');
    rmSync(join(f.internal, '.git'), { recursive: true });
    expect(() => approvedInternal(f.internal)).toThrow('its own git checkout');
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

it('schedule installation persists the resolved custom internal directory', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'schedule-internal-')));
  try {
    const bin = join(dir, 'bin');
    const train = join(dir, 'train');
    const home = join(dir, 'schedule-home');
    mkdirSync(bin);
    mkdirSync(join(train, '.git'), { recursive: true });
    mkdirSync(join(train, 'scripts'));
    writeFileSync(join(train, 'scripts/release-train.mjs'), '');
    writeFileSync(
      join(bin, 'git'),
      `#!${process.execPath}\nif (process.argv.includes('--git-common-dir')) console.log(${JSON.stringify(join(ROOT, '.git'))}); else if (process.argv[2] === 'rev-parse') console.log('a'.repeat(40));`,
      { mode: 0o755 },
    );
    writeFileSync(join(bin, 'launchctl'), `#!${process.execPath}\nprocess.exit(0);`, {
      mode: 0o755,
    });
    const result = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { schedule } from ${JSON.stringify(join(ROOT, 'scripts/release-train.mjs'))}; schedule({ at: ['09:00'] }, { home: ${JSON.stringify(home)}, platform: 'darwin' });`,
      ],
      {
        cwd: dir,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          OCMGR_TRAIN_DIR: train,
          OCMGR_INTERNAL_DIR: './custom & private/internal',
        },
      },
    );
    expect(result.status, result.stderr).toBe(0);
    const plist = readFileSync(
      join(home, 'Library/LaunchAgents/com.ocmgr.release-train.plist'),
      'utf8',
    );
    expect(plist).toContain(
      `<key>OCMGR_INTERNAL_DIR</key><string>${dir}/custom &amp; private/internal</string>`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
