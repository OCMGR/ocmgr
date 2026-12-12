/**
 * Versioned releases (scripts/release-version.mjs): the version a set of pull
 * requests earns, how each one is placed in CHANGELOG.md, and the section a
 * GitHub Release carries. Recovery tests run the real train and publisher
 * against disposable git history, with network, CI and deployment stand-ins.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  breakingNotes,
  compareVersions,
  type Entry,
  entryFor,
  imageTags,
  insertSection,
  latestVersion,
  nextVersion,
  parseArgs,
  renderSection,
  sectionBody,
} from '../scripts/release-version.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const pr = (number: number, labels: string[] = [], body = '') => ({
  number,
  title: `Change ${number}.`,
  labels,
  body,
});
const entry = (labels: string[], body = '') => entryFor(pr(1, labels, body)) as Entry;

describe('versions', () => {
  it('raises the minor for a breaking change before 1.0, and the patch otherwise', () => {
    expect(nextVersion('0.3.4', [entry([])])).toBe('0.3.5');
    expect(nextVersion('0.3.4', [entry(['enhancement'])])).toBe('0.3.5');
    expect(nextVersion('0.3.4', [entry(['breaking'])])).toBe('0.4.0');
  });

  it('follows semantic versioning from 1.0', () => {
    expect(nextVersion('1.2.3', [entry(['bug'])])).toBe('1.2.4');
    expect(nextVersion('1.2.3', [entry(['enhancement'])])).toBe('1.3.0');
    expect(nextVersion('1.2.3', [entry(['breaking', 'bug'])])).toBe('2.0.0');
  });

  it('compares versions numerically, with or without the v', () => {
    expect(compareVersions('v0.10.0', '0.9.9')).toBeGreaterThan(0);
    expect(compareVersions('1.0.0', 'v1.0.0')).toBe(0);
    expect(() => compareVersions('1.0', '1.0.0')).toThrow(/not a version/);
  });

  it('tags images with the version, its minor line and latest', () => {
    expect(imageTags('ghcr.io/ocmgr/datum', '0.4.1')).toEqual([
      'ghcr.io/ocmgr/datum:0.4.1',
      'ghcr.io/ocmgr/datum:0.4',
      'ghcr.io/ocmgr/datum:latest',
    ]);
  });
});

describe('pull requests', () => {
  it('places each one by its label, Changed when it has none, and leaves out no-changelog', () => {
    expect(entry([]).section).toBe('Changed');
    expect(entry(['enhancement']).section).toBe('Added');
    expect(entry(['bug']).section).toBe('Fixed');
    expect(entry(['Security']).section).toBe('Security');
    expect(entry(['deprecation']).section).toBe('Deprecated');
    expect(entry(['removal']).section).toBe('Removed');
    expect(entryFor(pr(1, ['no-changelog', 'bug']))).toBeNull();
    expect(entry([]).title).toBe('Change 1');
  });

  it('carries the upgrade steps from a breaking pull request description', () => {
    const body = [
      '## Summary',
      'Renames a variable.',
      '',
      '## Breaking changes',
      '<!-- what an operator must do -->',
      'Rename `OCMGR_OLD` to `OCMGR_NEW` in `deploy/.env`.',
      '',
      '### Details',
      'Still part of the notes.',
      '## Test plan',
      'pnpm test',
    ].join('\n');
    expect(breakingNotes(body)).toBe(
      'Rename `OCMGR_OLD` to `OCMGR_NEW` in `deploy/.env`.\n\n### Details\nStill part of the notes.',
    );
    expect(breakingNotes('## Upgrade notes\nRun `ocmgr migrate`.')).toBe('Run `ocmgr migrate`.');
    expect(breakingNotes('## Summary\nNothing to do.')).toBeNull();
    expect(breakingNotes('## Breaking changes\n<!-- fill in -->\n')).toBeNull();
    expect(entry(['breaking'], body)).toMatchObject({ breaking: true, section: 'Changed' });
  });
});

describe('CHANGELOG.md', () => {
  const entries = [
    entryFor(pr(10, ['enhancement'])),
    entryFor(pr(11, ['breaking', 'removal'], '## Breaking changes\nUse `--new`.')),
    entryFor(pr(12)),
    entryFor(pr(13, ['bug'])),
  ] as Entry[];
  const section = renderSection({ version: '0.2.0', date: '2026-12-04', entries });

  it('lists breaking changes first, with their upgrade steps, then the Keep a Changelog sections', () => {
    expect(section).toBe(
      [
        '## [0.2.0] - 2026-12-04',
        '',
        '### Breaking changes',
        '',
        '- **Change 11** ([#11](https://github.com/OCMGR/ocmgr/pull/11))',
        '',
        '  Use `--new`.',
        '',
        '### Added',
        '',
        '- Change 10 ([#10](https://github.com/OCMGR/ocmgr/pull/10))',
        '',
        '### Changed',
        '',
        '- Change 12 ([#12](https://github.com/OCMGR/ocmgr/pull/12))',
        '',
        '### Removed',
        '',
        '- **Breaking:** Change 11 ([#11](https://github.com/OCMGR/ocmgr/pull/11))',
        '',
        '### Fixed',
        '',
        '- Change 13 ([#13](https://github.com/OCMGR/ocmgr/pull/13))',
        '',
      ].join('\n'),
    );
  });

  it('can add the next section regardless of whether this checkout has released yet', () => {
    const changelog = readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8');
    const previous = latestVersion(changelog);
    const version = nextVersion(previous, []);
    const next = insertSection(
      changelog,
      renderSection({
        version,
        date: '2026-12-10',
        entries: [],
        intro: 'Next release.',
      }),
      { version, previous },
    );
    expect(latestVersion(next)).toBe(version);
    expect(sectionBody(next, version)).toBe('Next release.');
    if (previous) expect(sectionBody(next, previous)).toBe(sectionBody(changelog, previous));
  });

  it('adds a section above the newest one, with its compare link, and reads it back', () => {
    const empty = '# Changelog\n\nAll notable changes are documented here.\n';
    expect(latestVersion(empty)).toBeNull();
    const first = insertSection(
      empty,
      renderSection({ version: '0.1.0', date: '2026-12-01', entries: [], intro: 'First.' }),
      { version: '0.1.0' },
    );
    expect(latestVersion(first)).toBe('0.1.0');
    expect(first).toContain('[0.1.0]: https://github.com/OCMGR/ocmgr/releases/tag/v0.1.0');
    const second = insertSection(first, section, { version: '0.2.0', previous: '0.1.0' });
    expect(latestVersion(second)).toBe('0.2.0');
    expect(second.indexOf('## [0.2.0]')).toBeLessThan(second.indexOf('## [0.1.0]'));
    expect(
      second.indexOf('[0.2.0]: https://github.com/OCMGR/ocmgr/compare/v0.1.0...v0.2.0'),
    ).toBeLessThan(second.indexOf('[0.1.0]: '));
    expect(sectionBody(second, '0.1.0')).toBe('First.');
    expect(sectionBody(second, '0.2.0')).toBe(section.split('\n').slice(2).join('\n').trim());
    expect(() => insertSection(second, section, { version: '0.2.0' })).toThrow(/already has/);
  });
});

describe('the command line', () => {
  it('takes prepare or publish and refuses anything else', () => {
    expect(parseArgs(['prepare', '--version', 'v0.3.0', '--dry-run'])).toMatchObject({
      command: 'prepare',
      version: '0.3.0',
      dryRun: true,
    });
    expect(parseArgs(['publish', '--image', 'ghcr.io/ocmgr/datum']).image).toBe(
      'ghcr.io/ocmgr/datum',
    );
    for (const bad of [
      [],
      ['ship'],
      ['prepare', '--version', '1.0'],
      ['publish', '--version', '1.0.0'],
      ['publish', '--image'],
    ])
      expect(() => parseArgs(bad)).toThrow();
  });

  it('is a pnpm script', () => {
    const scripts = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).scripts;
    expect(scripts['release:prepare']).toBe('node scripts/release-version.mjs prepare');
    expect(scripts['release:publish']).toBe('node scripts/release-version.mjs publish');
  });
});

/** Real git history and release scripts; only external effects are substituted. */
function releaseFixture(remote = false) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ocmgr-version-recovery-')));
  const repo = join(dir, 'repo');
  const tree = join(dir, 'train');
  const stateFile = join(dir, 'state.json');
  const gitBinary = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  for (const path of ['repo/scripts', 'bin', 'tmp'])
    mkdirSync(join(dir, path), { recursive: true });
  const git = (...args: string[]) =>
    execFileSync(gitBinary, args, {
      cwd: repo,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Release test');
  git('config', 'user.email', 'release@example.test');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'tag.gpgsign', 'false');
  for (const script of [
    'release-train.mjs',
    'release-version.mjs',
    'ci-lock.mjs',
    'release-internal.mjs',
  ])
    copyFileSync(join(ROOT, 'scripts', script), join(repo, 'scripts', script));
  const stateCode = `
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
const file = ${JSON.stringify(stateFile)};
const state = JSON.parse(readFileSync(file, 'utf8'));
const save = () => writeFileSync(file, JSON.stringify(state));
const git = (...args) => execFileSync(${JSON.stringify(gitBinary)}, args, { encoding: 'utf8' }).trim();
`;
  const ciCode = `
const ci = sha => {
  state.tested.push(sha);
  state.statuses[sha] = state.fail === 'ci' ? 'failure' : 'success';
  state.receipt = { phase: 'finished', code: state.fail === 'ci' ? 1 : 0 };
  save();
  return state.receipt.code;
};
`;
  writeFileSync(
    join(repo, 'scripts/ci-local.mjs'),
    `${stateCode}
export const TARGETS = ['check'];
export const contextFor = t => 'local / ' + t;
${ciCode}
if (process.argv[1]?.endsWith('ci-local.mjs')) process.exitCode = ci(git('rev-parse', 'HEAD'));
`,
  );
  writeFileSync(
    join(repo, 'scripts/ci-remote.mjs'),
    `${stateCode}
${ciCode}
export const remoteLoad = () => ({ train: false });
export const remoteTrainState = () => ({ active: false, receipt: state.receipt });
export const runRemote = ({sha}) => { ci(sha); return 0; };
`,
  );
  // The deploy script lives in ocmgr-internal, cloned at ./internal/.
  mkdirSync(join(repo, 'internal/scripts'), { recursive: true });
  writeFileSync(
    join(repo, 'internal/scripts/release-local.mjs'),
    `${stateCode}
const sha = git('rev-parse', 'HEAD');
state.deployAttempts.push(sha);
if (state.fail === 'deploy') { save(); process.exit(1); }
state.deployed = sha; save();
`,
  );
  // ocmgr-internal is its own checkout; the train deploys an approved commit of it.
  writeFileSync(join(repo, '.gitignore'), 'internal/\n');
  const internalGit = (...args: string[]) =>
    execFileSync(gitBinary, args, { cwd: join(repo, 'internal'), stdio: 'ignore' });
  internalGit('init', '-q', '-b', 'main');
  internalGit('add', '.');
  internalGit(
    '-c',
    'user.name=Release test',
    '-c',
    'user.email=release@example.test',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'deployer',
  );
  internalGit('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const executable = (name: string, code: string) =>
    writeFileSync(join(dir, 'bin', name), `#!${process.execPath}\n${stateCode}\n${code}`, {
      mode: 0o755,
    });
  executable(
    'git',
    `
const args = process.argv.slice(2);
while (args[0] === '-c') args.splice(0, 2);
if (args[0] === 'fetch') process.exit(0);
if (args[0] === 'ls-remote') {
  const tag = args.at(-1).replace('refs/tags/', '').replace('^{}', '');
  if (state.tags[tag]) console.log(state.tags[tag] + '\\t' + args.at(-1));
  process.exit(0);
}
if (args[0] === 'push') {
  const ref = args.at(-1);
  state.tags[ref.replace('refs/tags/', '')] = git('rev-parse', ref + '^{commit}');
  save(); process.exit(0);
}
const result = spawnSync(${JSON.stringify(gitBinary)}, args, { stdio: 'inherit' });
process.exit(result.status ?? 1);
`,
  );
  executable(
    'gh',
    `
const args = process.argv.slice(2);
if (args[0] === 'repo') { console.log('OCMGR/ocmgr'); process.exit(0); }
const status = args.find(a => a.includes('/commits/'));
if (status) {
  const sha = status.split('/commits/')[1].split('/')[0];
  console.log(JSON.stringify(state.statuses[sha] ? [{context:'local / check', state:state.statuses[sha], id:state.tested.length}] : []));
  process.exit(0);
}
if (args.includes('POST')) {
  if (state.fail === 'github') { console.error('HTTP 503'); process.exit(1); }
  const tag = args.find(a => a.startsWith('tag_name=')).slice(9);
  const bodyFile = args.find(a => a.startsWith('body=@')).slice(6);
  state.releases[tag] = { id: 1, draft: true, body: readFileSync(bodyFile, 'utf8') };
  state.publications++; save(); console.log(JSON.stringify(state.releases[tag])); process.exit(0);
}
if (args.includes('PATCH')) {
  for (const release of Object.values(state.releases)) release.draft = false;
  save(); console.log('{}'); process.exit(0);
}
const tag = args.find(a => a.includes('/releases/tags/'))?.split('/releases/tags/')[1];
if (args.includes('--paginate')) {
  const version = args.at(-1).match(/v[0-9]+\\.[0-9]+\\.[0-9]+/)[0];
  if (state.releases[version]) console.log(JSON.stringify(state.releases[version]));
  process.exit(0);
}
if (tag && state.releases[tag] && !state.releases[tag].draft) console.log(JSON.stringify(state.releases[tag]));
else { console.error('HTTP 404'); process.exit(1); }
`,
  );
  executable(
    'docker',
    `
state.images.push(process.argv.slice(2)); save();
if (state.fail === 'image') process.exit(1);
`,
  );
  executable(
    'flyctl',
    `console.log(JSON.stringify([{ Labels: { 'org.opencontainers.image.revision': state.deployed } }]));`,
  );
  executable('pnpm', 'process.exit(0);');
  executable('osascript', 'process.exit(0);');
  const empty = '# Changelog\n\nAll notable changes.\n';
  writeFileSync(join(repo, 'CHANGELOG.md'), empty);
  const commit = (message: string, notes?: string) => {
    if (notes !== undefined)
      writeFileSync(join(repo, 'CHANGELOG.md'), `${empty}\n## [0.1.0] - 2026-12-10\n\n${notes}\n`);
    git('add', '.');
    git('commit', '-qm', message, '--allow-empty');
    const sha = git('rev-parse', 'HEAD');
    git('update-ref', 'refs/remotes/origin/main', sha);
    return sha;
  };
  const base = commit('Before releases');
  const candidate = commit('Release v0.1.0', 'Initial release notes.');
  type State = {
    fail: string;
    tags: Record<string, string>;
    releases: Record<string, { id: number; draft: boolean; body: string }>;
    statuses: Record<string, string>;
    tested: string[];
    deployed: string;
    deployAttempts: string[];
    images: string[][];
    publications: number;
    receipt?: { phase: string; code: number };
  };
  const read = (): State => JSON.parse(readFileSync(stateFile, 'utf8'));
  const patch = (input: Partial<State>) =>
    writeFileSync(stateFile, JSON.stringify({ ...read(), ...input }));
  writeFileSync(
    stateFile,
    JSON.stringify({
      fail: '',
      tags: {},
      releases: {},
      statuses: {},
      tested: [],
      deployed: base,
      deployAttempts: [],
      images: [],
      publications: 0,
    }),
  );
  const run = (args: string[] = [], image = 'ghcr.io/example/datum') => {
    // launchd runs the worktree's previous copy; the first run has no worktree yet.
    const driver = existsSync(join(tree, 'scripts/release-train.mjs')) ? tree : repo;
    return spawnSync(
      process.execPath,
      [join(driver, 'scripts/release-train.mjs'), '--no-evidence', ...args],
      {
        cwd: repo,
        encoding: 'utf8',
        timeout: 20_000,
        env: {
          ...process.env,
          PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
          TMPDIR: join(dir, 'tmp'),
          OCMGR_TRAIN_DIR: tree,
          OCMGR_CI_REMOTE: remote ? 'ci-test' : '',
          OCMGR_RELEASE_IMAGE: image,
        },
      },
    );
  };
  const savedFile = `${tree}.candidate.json`;
  return {
    candidate,
    base,
    commit,
    patch,
    read,
    run,
    savedFile,
    saveAccepted: (sha: string) =>
      writeFileSync(
        savedFile,
        JSON.stringify({
          candidate: sha,
          host: 'ci-test',
          attempt: 'before-driver-restart',
          createdAt: Date.now(),
        }),
      ),
    saved: () => (existsSync(savedFile) ? JSON.parse(readFileSync(savedFile, 'utf8')) : null),
    close: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe('release failure transitions with real selection and publication', {
  timeout: 30_000,
}, () => {
  for (const restart of [false, true]) {
    it(`fixes a failed candidate forward with revised notes (saved driver: ${restart})`, () => {
      const f = releaseFixture(restart);
      try {
        f.patch({ fail: 'ci' });
        expect(f.run().status).toBe(1);
        expect(f.read().tags).toEqual({});
        if (restart) f.saveAccepted(f.candidate);
        const fix = f.commit(
          'Fix release and update notes',
          'Initial release notes.\n\n### Fixed\n\n- Correct startup.',
        );
        f.commit('Unrelated subsequent merge');
        f.patch({ fail: '' });
        const result = f.run();
        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(f.read().tested).toEqual([f.candidate, fix]);
        expect(f.read().tags['v0.1.0']).toBe(fix);
        expect(f.read().releases['v0.1.0']?.body).toContain('Correct startup.');
        expect(f.read().deployed).toBe(fix);
      } finally {
        f.close();
      }
    });
  }

  for (const green of [false, true]) {
    it(`retains accepted ${green ? 'green' : 'explicitly retried'} candidate after newer notes merge`, () => {
      const f = releaseFixture(true);
      try {
        f.patch({
          statuses: { [f.candidate]: green ? 'success' : 'failure' },
          receipt: { phase: 'finished', code: green ? 0 : 1 },
        });
        f.saveAccepted(f.candidate);
        f.commit('Fix with revised notes', 'Revised notes on main.');
        const result = f.run(green ? [] : ['--retry']);
        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(f.read().tags['v0.1.0']).toBe(f.candidate);
        expect(f.read().releases['v0.1.0']?.body).toContain('Initial release notes.');
        expect(f.read().tested).toEqual(green ? [] : [f.candidate]);
      } finally {
        f.close();
      }
    });
  }

  for (const remote of [false, true]) {
    for (const failure of ['github', 'image', 'deploy']) {
      it(`resumes ${remote ? 'remote' : 'local'} CI after ${failure} failure without losing the tagged SHA`, () => {
        const f = releaseFixture(remote);
        try {
          f.patch({ fail: failure });
          const failed = f.run();
          expect(failed.status, failed.stdout + failed.stderr).toBe(1);
          expect(f.read().tags['v0.1.0']).toBe(f.candidate);
          expect(f.read().deployed).toBe(f.base);
          expect(f.saved()).toMatchObject({
            candidate: f.candidate,
            publicationComplete: failure === 'deploy',
            image: 'ghcr.io/example/datum',
          });
          expect(f.read().deployAttempts).toHaveLength(failure === 'deploy' ? 1 : 0);
          expect(f.read().releases['v0.1.0']?.draft).toBe(
            failure === 'github' ? undefined : failure !== 'deploy',
          );
          const images = f.read().images.length;
          f.commit('Newer main after failure', 'Newer notes must not replace the tagged release.');
          f.patch({ fail: '' });
          // Restart with changed configuration: the saved image repository wins.
          const resumed = f.run(remote ? ['--retry'] : [], 'ghcr.io/example/changed');
          expect(resumed.status, resumed.stdout + resumed.stderr).toBe(0);
          expect(f.read().tested).toEqual([f.candidate]);
          expect(f.read().deployed).toBe(f.candidate);
          expect(f.read().releases['v0.1.0']).toMatchObject({
            draft: false,
            body: 'Initial release notes.\n',
          });
          expect(f.read().images).toHaveLength(images + (failure === 'deploy' ? 0 : 1));
          expect(f.read().images.at(-1)).toContain('ghcr.io/example/datum:0.1.0');
          expect(f.read().publications).toBe(1);
          expect(f.saved()).toBeNull();
        } finally {
          f.close();
        }
      });
    }
  }

  it('publishes without an optional image and leaves subsequent trains nothing to retry', () => {
    const f = releaseFixture();
    try {
      const result = f.run([], '');
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(f.read().images).toEqual([]);
      expect(f.read().releases['v0.1.0']?.draft).toBe(false);
      const next = f.run([], '');
      expect(next.status, next.stdout + next.stderr).toBe(0);
      expect(f.read().publications).toBe(1);
      expect(f.read().deployAttempts).toEqual([f.candidate]);
    } finally {
      f.close();
    }
  });

  it('recovers an unfinished tagged publication even without a saved driver record', () => {
    const f = releaseFixture();
    try {
      f.patch({ fail: 'image' });
      expect(f.run().status).toBe(1);
      rmSync(f.savedFile);
      f.commit('Newer main');
      f.patch({ fail: '' });
      const result = f.run();
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(f.read().deployed).toBe(f.candidate);
      expect(f.read().releases['v0.1.0']?.draft).toBe(false);
    } finally {
      f.close();
    }
  });
});
