import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { contextFor, RELEASE_TARGETS, TARGETS } from '../scripts/ci-local.mjs';
import {
  breakingNotes,
  compareVersions,
  type Entry,
  entryFor,
  hasLiveSuites,
  imageTags,
  insertSection,
  latestVersion,
  missingReleaseStatuses,
  nextVersion,
  parseArgs,
  renderSection,
  requiredStatuses,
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

describe('publication gate', () => {
  const green = (targets: readonly string[]) =>
    new Map(targets.map((target) => [contextFor(target), 'success']));
  it('requires the live suites as well as every target all runs', async () => {
    expect(await missingReleaseStatuses(green(RELEASE_TARGETS))).toEqual([]);
    expect(await missingReleaseStatuses(green(TARGETS))).toEqual([contextFor('live')]);
    const red = green(RELEASE_TARGETS).set(contextFor('live'), 'failure');
    expect(await missingReleaseStatuses(red)).toEqual([contextFor('live')]);
  });
  it('treats a pending or errored status as not passed', async () => {
    const statuses = green(RELEASE_TARGETS)
      .set(contextFor('check'), 'pending')
      .set(contextFor('live'), 'error');
    expect(await missingReleaseStatuses(statuses)).toEqual([
      contextFor('check'),
      contextFor('live'),
    ]);
  });

  /** Runs `release:publish` on a tagged commit with a fake git and gh. The list never shows a draft. */
  const publishDraft = (answer: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'ocmgr-release-publish-'));
    const sha = 'a'.repeat(40);
    const calls = join(dir, 'calls');
    const statuses = RELEASE_TARGETS.map((target) => ({
      context: contextFor(target),
      state: 'success',
    }));
    const fake = (name: string, cases: string) =>
      writeFileSync(join(dir, name), `#!/bin/sh\ncase " $* " in\n${cases}\nesac\n`, {
        mode: 0o755,
      });
    fake(
      'git',
      `*" show "*) printf '## [0.0.1]\\n\\nNotes.\\n' ;;
*" ls-remote "*) echo '${sha}' ;;
*" ls-tree "*) echo scripts/ci-live.mjs ;;
*" fetch "* | *" merge-base "*) ;;
*) exit 1 ;;`,
    );
    fake(
      'gh',
      `*" POST "*) echo POST >> '${calls}'; echo '${answer}' ;;
*" PATCH "*) echo "$*" >> '${calls}' ;;
*"/status?"*) echo '${JSON.stringify([{ statuses }])}' ;;
*"/releases/tags/"*) echo 'HTTP 404' >&2; exit 1 ;;
*"/releases?"*) ;;
*) exit 1 ;;`,
    );
    try {
      const run = spawnSync(
        process.execPath,
        [join(ROOT, 'scripts/release-version.mjs'), 'publish', '--commit', sha],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${dir}:${process.env.PATH}`,
            OCMGR_RELEASE_IMAGE: '',
          },
        },
      );
      return { ...run, calls: readFileSync(calls, 'utf8').trim().split('\n') };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  it('publishes the draft it just created when the list does not show it yet', () => {
    const run = publishDraft('{"id":7,"draft":true}');
    expect(run.status, run.stderr).toBe(0);
    expect(run.calls).toHaveLength(2);
    expect(run.calls[1]).toContain('releases/7 -F draft=false');
  });
  it.each(['{}', '{"id":7}', '{"draft":true}'])('stops when creating the draft answers %s', (a) => {
    const run = publishDraft(a);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('GitHub did not answer with the new draft for v0.0.1');
    expect(run.calls).toEqual(['POST']);
  });

  it('does not ask for live of a commit that predates the live suites', async () => {
    // v0.3.3 (c0cb2f2) was tagged before #95: no scripts/ci-live.mjs, so it
    // can never carry `local / live`, and finishing its publication must not stall.
    expect(await missingReleaseStatuses(green(TARGETS), { liveSuites: false })).toEqual([]);
    expect(await missingReleaseStatuses(new Map(), { liveSuites: false })).toEqual(
      TARGETS.map(contextFor),
    );
  });
  it('checks every status page and keeps the newest live result', () => {
    const live = contextFor('live');
    const statuses = requiredStatuses('HEAD', ROOT, (cmd, args) => {
      expect(cmd).toBe('gh');
      expect(args).toEqual(expect.arrayContaining(['--paginate', '--slurp']));
      return JSON.stringify([
        { statuses: [{ context: contextFor('check'), state: 'success' }] },
        { statuses: [{ context: live, state: 'failure' }] },
        { statuses: [{ context: live, state: 'success' }] },
      ]);
    });
    expect(statuses.get(live)).toBe('failure');
  });
  it('only waives live before the suites existed, even after a rename', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'release-history-'));
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        [
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'user.name=t',
          '-c',
          'user.email=t@example.com',
          ...args,
        ],
        { cwd, encoding: 'utf8' },
      ).trim();
    const commit = () => git('commit', '--no-gpg-sign', '--allow-empty', '-m', 'fixture');
    try {
      git('init', '-q');
      commit();
      const old = git('rev-parse', 'HEAD');
      mkdirSync(join(cwd, 'scripts'));
      writeFileSync(join(cwd, 'scripts/ci-live.mjs'), '');
      git('add', 'scripts');
      commit();
      expect(hasLiveSuites('HEAD', cwd)).toBe(true);
      expect(hasLiveSuites(old, cwd)).toBe(false);
      git('mv', 'scripts/ci-live.mjs', 'scripts/renamed.mjs');
      commit();
      expect(hasLiveSuites('HEAD', cwd)).toBe(true);
      expect(() => hasLiveSuites('0'.repeat(40), cwd)).toThrow();
      writeFileSync(join(cwd, '.git/shallow'), `${git('rev-parse', 'HEAD')}\n`);
      expect(() => hasLiveSuites('HEAD', cwd)).toThrow(/shallow/);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
