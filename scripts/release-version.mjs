#!/usr/bin/env node
/**
 * Versioned releases: semantic versions (0.x until the API settles), a
 * CHANGELOG.md in Keep a Changelog format, a `v<version>` tag and a GitHub
 * Release for each one. Not every train is a release: a release is a
 * CHANGELOG section somebody chose to merge.
 *
 *   pnpm release:prepare                       # write the next section from the merged PRs
 *   pnpm release:prepare --version 0.4.0       # the same, with the version you choose
 *   pnpm release:prepare --dry-run             # print the section; write nothing
 *   pnpm release:publish [--commit <sha>] [--dry-run]           # tag and publish the pending version
 *   pnpm release:publish --image ghcr.io/ocmgr/datum   # and push a versioned image
 *
 * The flow:
 * 1. Every pull request carries the labels that place it in the changelog:
 *    `breaking` (with a `## Breaking changes` section in its description),
 *    `enhancement`, `bug`, `security`, `deprecation`, `removal`, or
 *    `no-changelog`. A pull request with none of them is listed as Changed.
 * 2. `pnpm release:prepare` reads the pull requests merged since the last tag
 *    and writes the next section to CHANGELOG.md. A breaking change raises the
 *    minor version while the major is 0, and the major after; anything else
 *    raises the patch (an addition raises the minor from 1.0). Review the
 *    section, then merge it in a pull request titled "Release v<version>".
 * 3. The release train sees a CHANGELOG version with no tag, runs full CI on
 *    the commit that last updated its notes, and if it passes runs
 *    `pnpm release:publish`: an annotated tag on that commit and a GitHub
 *    Release whose notes are the section. The Release stays draft until the
 *    optional OCMGR_RELEASE_IMAGE push succeeds. Publication gates deployment;
 *    the train retains the exact commit through publication and deploy failures.
 *    To fix a failed untagged candidate forward, merge the fix with an update
 *    to that pending version’s notes. The next scheduled train selects it;
 *    --retry instead retests the retained candidate. Green accepted candidates
 *    survive driver restarts even when newer notes have merged.
 *
 * `publish` refuses a commit without every RELEASE_TARGETS status green (`all`
 * and `live`; `all` alone for a commit from before the live suites), one that is not on main, and a version whose tag already points somewhere else.
 * Running it again after a partial failure finishes what is missing.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const REPO = 'OCMGR/ocmgr';
const REPO_URL = `https://github.com/${REPO}.git`;
const CHANGELOG = 'CHANGELOG.md';

/** Section headings, in the order a release lists them. */
export const SECTIONS = ['Added', 'Changed', 'Deprecated', 'Removed', 'Fixed', 'Security'];
/** Pull request label → changelog section. `breaking` and `no-changelog` are not sections. */
export const LABELS = {
  enhancement: 'Added',
  deprecation: 'Deprecated',
  removal: 'Removed',
  bug: 'Fixed',
  security: 'Security',
};
export const BREAKING = 'breaking';
export const SKIP = 'no-changelog';

class Usage extends Error {}

// ── Pure helpers, tested in test/release-version.test.ts ─────────────────────

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function parseVersion(text) {
  const m = SEMVER.exec(String(text ?? '').replace(/^v/, ''));
  if (!m) throw new Usage(`not a version: ${text} (expected MAJOR.MINOR.PATCH)`);
  return m.slice(1, 4).map(Number);
}

export function compareVersions(a, b) {
  const [x, y] = [parseVersion(a), parseVersion(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

/** The next version after `current`, given the entries going into it. */
export function nextVersion(current, entries) {
  const [major, minor, patch] = parseVersion(current ?? '0.0.0');
  const breaking = entries.some((e) => e.breaking);
  const added = entries.some((e) => e.section === 'Added' || e.section === 'Deprecated');
  if (major === 0) return breaking ? `0.${minor + 1}.0` : `0.${minor}.${patch + 1}`;
  if (breaking) return `${major + 1}.0.0`;
  if (added) return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

/** The text under a `## Breaking changes` (or `## Upgrade notes`) heading, or null. */
export function breakingNotes(body) {
  const lines = String(body ?? '')
    .replace(/\r\n/g, '\n')
    .split('\n');
  const start = lines.findIndex((l) => /^#{2,3}\s+(breaking changes?|upgrade notes)\s*$/i.test(l));
  if (start < 0) return null;
  const level = lines[start].match(/^#+/)[0].length;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => {
    const h = l.match(/^(#+)\s/);
    return h && h[1].length <= level;
  });
  const text = (end < 0 ? rest : rest.slice(0, end))
    .join('\n')
    .replace(/<!--[\s\S]*?-->/g, '')
    .trim();
  return text || null;
}

/**
 * One changelog entry from a merged pull request, or null when it is left out.
 * @param {{number: number, title: string, labels: string[], body?: string}} pr
 */
export function entryFor(pr) {
  const labels = pr.labels.map((l) => l.toLowerCase());
  if (labels.includes(SKIP)) return null;
  const breaking = labels.includes(BREAKING);
  const section = labels.map((l) => LABELS[l]).find(Boolean) ?? 'Changed';
  return {
    number: pr.number,
    title: pr.title.trim().replace(/\.$/, ''),
    section,
    breaking,
    notes: breaking ? breakingNotes(pr.body) : null,
  };
}

/** A CHANGELOG section for one version. */
export function renderSection({ version, date, entries, repo = REPO, intro }) {
  const link = (n) => `[#${n}](https://github.com/${repo}/pull/${n})`;
  const out = [`## [${version}] - ${date}`, ''];
  if (intro) out.push(intro, '');
  const breaking = entries.filter((e) => e.breaking);
  if (breaking.length) {
    out.push('### Breaking changes', '');
    for (const e of breaking) {
      out.push(`- **${e.title}** (${link(e.number)})`);
      if (e.notes) out.push('', ...e.notes.split('\n').map((l) => (l ? `  ${l}` : '')), '');
    }
    if (out.at(-1) !== '') out.push('');
  }
  for (const section of SECTIONS) {
    const items = entries.filter((e) => e.section === section);
    if (!items.length) continue;
    out.push(`### ${section}`, '');
    for (const e of items)
      out.push(`- ${e.breaking ? '**Breaking:** ' : ''}${e.title} (${link(e.number)})`);
    out.push('');
  }
  return `${out.join('\n').trimEnd()}\n`;
}

const HEADING = /^## \[(\d+\.\d+\.\d+)\]/m;

/** The newest released version a CHANGELOG lists, or null. */
export function latestVersion(changelog) {
  return HEADING.exec(changelog ?? '')?.[1] ?? null;
}

/** The body of one version's section, without its heading, for the GitHub Release. */
export function sectionBody(changelog, version) {
  const lines = changelog.split('\n');
  const start = lines.findIndex((l) => l.startsWith(`## [${version}]`));
  if (start < 0) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^## /.test(l) || /^\[[^\]]+\]:\s/.test(l));
  return (end < 0 ? rest : rest.slice(0, end)).join('\n').trim();
}

/**
 * The CHANGELOG with a new section above the newest one, and its compare link
 * at the top of the link definitions at the bottom.
 */
export function insertSection(changelog, section, { version, previous, repo = REPO }) {
  if (changelog.includes(`## [${version}]`)) throw new Usage(`${CHANGELOG} already has ${version}`);
  const lines = changelog.replace(/\s*$/, '\n').split('\n');
  let at = lines.findIndex((l) => /^## \[/.test(l));
  if (at < 0) {
    at = lines.findIndex((l) => /^\[[^\]]+\]:\s/.test(l));
    if (at < 0) at = lines.length - 1;
  }
  lines.splice(at, 0, '', ...section.trimEnd().split('\n'), '');
  const url = previous
    ? `https://github.com/${repo}/compare/v${previous}...v${version}`
    : `https://github.com/${repo}/releases/tag/v${version}`;
  const ref = `[${version}]: ${url}`;
  const firstRef = lines.findIndex((l) => /^\[\d+\.\d+\.\d+\]:\s/.test(l));
  if (firstRef < 0) {
    while (lines.at(-1) === '') lines.pop();
    lines.push('', ref);
  } else lines.splice(firstRef, 0, ref);
  return `${lines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd()}\n`;
}

// ── git and gh ───────────────────────────────────────────────────────────────

function sh(cmd, args, opts = {}) {
  return spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });
}
function out(cmd, args, opts) {
  const r = sh(cmd, args, opts);
  return r.status === 0 ? r.stdout.trim() : null;
}
function must(cmd, args, opts) {
  const r = sh(cmd, args, opts);
  if (r.status !== 0)
    throw new Error(
      `${cmd} ${args.slice(0, 3).join(' ')} failed: ${(r.stderr || r.stdout || '').trim()}`,
    );
  return r.stdout.trim();
}
/** Git with gh's credentials, the way release-local pushes its lock tag. */
function ghGit(args, cwd) {
  return sh(
    'git',
    ['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential', ...args],
    { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
  );
}

/** Whether `v<version>` exists on GitHub, and the commit it names. */
export function remoteTag(version, cwd = ROOT) {
  const r = ghGit(['ls-remote', '--tags', REPO_URL, `refs/tags/v${version}^{}`], cwd);
  if (r.status !== 0) throw new Error(`git ls-remote failed: ${(r.stderr || '').trim()}`);
  const peeled = r.stdout.trim().split('\t')[0];
  if (peeled) return peeled;
  const plain = ghGit(['ls-remote', '--tags', REPO_URL, `refs/tags/v${version}`], cwd);
  if (plain.status !== 0) throw new Error(`git ls-remote failed: ${(plain.stderr || '').trim()}`);
  return plain.stdout.trim().split('\t')[0] || null;
}

/** A public Release is the completion receipt: drafts still need publication. */
function githubRelease(version, cwd) {
  const r = sh('gh', ['api', `repos/${REPO}/releases/tags/v${version}`], { cwd });
  if (r.status === 0) return JSON.parse(r.stdout);
  if (!/\b404\b/.test(r.stderr || ''))
    throw new Error(`cannot read GitHub Release v${version}: ${(r.stderr || '').trim()}`);
  // The tag endpoint returns published releases only. Authenticated listing
  // includes drafts for the publisher; paginate so a draft never gets lost.
  const draft = must(
    'gh',
    [
      'api',
      '--paginate',
      `repos/${REPO}/releases?per_page=100`,
      '--jq',
      `.[] | select(.tag_name == "v${version}")`,
    ],
    { cwd },
  );
  return draft ? JSON.parse(draft) : null;
}

/**
 * Create the draft Release and return GitHub's own answer. Reading it back can
 * miss it: the list leaves out a new draft for a while.
 */
function createDraft(tag, notes, cwd) {
  const dir = mkdtempSync(join(tmpdir(), 'ocmgr-release-notes-'));
  try {
    const file = join(dir, 'notes.md');
    writeFileSync(file, `${notes}\n`);
    const created = must(
      'gh',
      [
        'api',
        '-X',
        'POST',
        `repos/${REPO}/releases`,
        '-f',
        `tag_name=${tag}`,
        '-f',
        `name=${tag}`,
        '-F',
        `body=@${file}`,
        '-F',
        'draft=true',
        '-F',
        'prerelease=false',
        '-f',
        'make_latest=false',
      ],
      { cwd },
    );
    const release = JSON.parse(created);
    if (!Number.isInteger(release.id) || release.draft !== true)
      throw new Error(`GitHub did not answer with the new draft for ${tag}`);
    return release;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Untagged versions select the latest first-parent change to their notes.
 * Tagged but unfinished publications retain the tag's immutable commit.
 */
export function pendingRelease({ cwd = ROOT, ref = 'origin/main' } = {}) {
  const changelog = out('git', ['show', `${ref}:${CHANGELOG}`], { cwd });
  const version = latestVersion(changelog);
  if (!version) return null;
  const tagged = remoteTag(version, cwd);
  if (tagged) {
    const release = githubRelease(version, cwd);
    return release && !release.draft ? null : { version, commit: tagged };
  }
  const commits = must('git', ['log', '--first-parent', '--format=%H', ref, '--', CHANGELOG], {
    cwd,
  }).split('\n');
  for (const commit of commits) {
    const current = out('git', ['show', `${commit}:${CHANGELOG}`], { cwd });
    const parent = out('git', ['show', `${commit}^1:${CHANGELOG}`], { cwd });
    if (
      latestVersion(current) === version &&
      sectionBody(current, version) !== sectionBody(parent ?? '', version)
    )
      return { version, commit };
  }
  throw new Error(`cannot find the commit that wrote ${version} in ${CHANGELOG}`);
}

export function requiredStatuses(sha, cwd, run = must) {
  const pages = JSON.parse(
    run(
      'gh',
      ['api', '--paginate', '--slurp', `repos/${REPO}/commits/${sha}/status?per_page=100`],
      { cwd },
    ),
  );
  const latest = new Map();
  for (const { statuses } of pages)
    for (const { context, state } of statuses) if (!latest.has(context)) latest.set(context, state); // newest first
  return latest;
}

/**
 * A release needs every target `all` runs and the live suites (RELEASE_TARGETS),
 * except that a commit from before the live suites existed (#95) cannot run
 * them and so is held to `all` alone: v0.3.3 was tagged that way, and finishing
 * or re-running its publication must not stall on a status it can never carry.
 */
export async function missingReleaseStatuses(statuses, { liveSuites = true } = {}) {
  const { RELEASE_TARGETS, contextFor } = await import(join(ROOT, 'scripts/ci-local.mjs'));
  return RELEASE_TARGETS.filter((target) => liveSuites || target !== 'live')
    .map(contextFor)
    .filter((c) => statuses.get(c) !== 'success');
}

/** Removing or renaming the suites cannot restore the pre-#95 exemption. */
export function hasLiveSuites(sha, cwd) {
  const path = 'scripts/ci-live.mjs';
  if (must('git', ['ls-tree', '--name-only', sha, path], { cwd })) return true;
  if (must('git', ['log', '-1', '--full-history', '--format=%H', sha, '--', path], { cwd }))
    return true;
  if (must('git', ['rev-parse', '--is-shallow-repository'], { cwd }) === 'true')
    throw new Error(
      `Cannot verify whether ${sha} predates live CI in a shallow checkout. Fetch the full history and retry.`,
    );
  return false;
}

function pullRequest(number, cwd) {
  const pr = JSON.parse(
    must(
      'gh',
      [
        'api',
        `repos/${REPO}/pulls/${number}`,
        '--jq',
        '{number,title,body,labels:[.labels[].name]}',
      ],
      { cwd },
    ),
  );
  return { ...pr, body: pr.body ?? '' };
}

// ── Commands ─────────────────────────────────────────────────────────────────

async function prepare(options) {
  const cwd = ROOT;
  must('git', ['fetch', '-q', 'origin', 'main', '+refs/tags/v*:refs/tags/v*'], { cwd });
  const pending = pendingRelease({ cwd });
  if (pending)
    throw new Usage(
      `v${pending.version} is in ${CHANGELOG} on main but not published yet; update its notes with any fix, then let the train publish it`,
    );
  const previous = out(
    'git',
    ['describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*', 'origin/main'],
    {
      cwd,
    },
  )?.replace(/^v/, '');
  const log = previous
    ? must('git', ['log', '--first-parent', '--format=%H%x09%s', `v${previous}..origin/main`], {
        cwd,
      })
    : '';
  const entries = [];
  const missingNotes = [];
  for (const line of log ? log.split('\n').reverse() : []) {
    const subject = line.slice(line.indexOf('\t') + 1);
    const number = subject.match(/\(#(\d+)\)\s*$/)?.[1];
    if (!number) {
      console.error(
        `release:prepare: ${line.slice(0, 8)} "${subject}" has no pull request; left out`,
      );
      continue;
    }
    const entry = entryFor(pullRequest(Number(number), cwd));
    if (!entry) continue;
    if (entry.breaking && !entry.notes) missingNotes.push(`#${entry.number} ${entry.title}`);
    entries.push(entry);
  }
  if (missingNotes.length)
    throw new Usage(
      `these breaking pull requests have no "## Breaking changes" section saying what to do on upgrade; add one to each description and run again:\n  ${missingNotes.join('\n  ')}`,
    );
  if (previous && !entries.length) throw new Usage(`nothing to release since v${previous}`);
  if (!previous && !options.version)
    throw new Usage('there is no release yet; choose the first version with --version');
  const version = options.version ?? nextVersion(previous, entries);
  if (previous && compareVersions(version, previous) <= 0)
    throw new Usage(`${version} is not newer than v${previous}`);
  const section = renderSection({
    version,
    date: new Date().toISOString().slice(0, 10),
    entries,
    intro: previous ? undefined : 'The first versioned release.',
  });
  if (options.dryRun) {
    process.stdout.write(section);
    return 0;
  }
  const file = join(cwd, CHANGELOG);
  writeFileSync(file, insertSection(readFileSync(file, 'utf8'), section, { version, previous }));
  console.log(
    [
      `release:prepare: wrote ${version} to ${CHANGELOG} (${entries.length} pull requests${previous ? ` since v${previous}` : ''}).`,
      'Edit the wording if it helps, then merge it in a pull request titled',
      `"Release v${version}" with the no-changelog label. The next release train tests`,
      'that commit, tags it, publishes the GitHub Release and deploys it.',
    ].join('\n'),
  );
  return 0;
}

async function publish(options) {
  const cwd = ROOT;
  must('git', ['fetch', '-q', 'origin', 'main'], { cwd });
  // The train passes its tested SHA. No argument remains compatible with the
  // previous scheduled driver and with manual retries of a tagged release.
  const pending = options.commit ? null : pendingRelease({ cwd });
  const version = latestVersion(
    out('git', ['show', `${options.commit ?? 'origin/main'}:${CHANGELOG}`], { cwd }),
  );
  if (!version) throw new Usage(`${CHANGELOG} lists no version yet; run pnpm release:prepare`);
  const tag = `v${version}`;
  const tagged = remoteTag(version, cwd);
  const commit = options.commit ?? tagged ?? pending?.commit;
  if (!commit) throw new Error(`cannot find candidate for ${tag}`);
  if (tagged && tagged !== commit) throw new Error(`${tag} already points to another commit`);
  if (sh('git', ['merge-base', '--is-ancestor', commit, 'origin/main'], { cwd }).status !== 0)
    throw new Error(`${commit} is not on main`);
  const liveSuites = hasLiveSuites(commit, cwd);
  const missing = await missingReleaseStatuses(requiredStatuses(commit, cwd), { liveSuites });
  if (missing.length)
    throw new Error(
      `${commit.slice(0, 8)} has not passed full CI (${missing.join(', ')}); run pnpm ci:local all${liveSuites ? ' live' : ''} on it first`,
    );
  const changelog = must('git', ['show', `${commit}:${CHANGELOG}`], { cwd });
  const notes = sectionBody(changelog, version);
  if (!notes) throw new Error(`${CHANGELOG} at ${commit.slice(0, 8)} has no ${version} section`);
  if (options.dryRun) {
    console.log(
      `release:publish: would tag ${commit.slice(0, 8)} as ${tag} and publish:\n\n${notes}`,
    );
    if (options.image)
      console.log(`\nrelease:publish: would push ${imageTags(options.image, version).join(', ')}`);
    return 0;
  }

  if (!tagged) {
    const tagged = sh('git', ['tag', '-a', tag, commit, '-m', `Datum ${tag}`], { cwd });
    if (tagged.status !== 0 && out('git', ['rev-parse', `${tag}^{commit}`], { cwd }) !== commit)
      throw new Error(`git tag ${tag} failed: ${(tagged.stderr || '').trim()}`);
    const pushed = ghGit(['push', '--no-follow-tags', REPO_URL, `refs/tags/${tag}`], cwd);
    if (pushed.status !== 0)
      throw new Error(`could not push ${tag}: ${(pushed.stderr || '').trim()}`);
    console.log(`release:publish: tagged ${commit.slice(0, 8)} as ${tag}`);
  }

  let release = githubRelease(version, cwd);
  if (release) console.log(`release:publish: the GitHub Release for ${tag} already exists`);
  else release = createDraft(tag, notes, cwd);

  if (options.image) pushImage(options.image, version, commit, cwd);
  if (release.draft)
    must(
      'gh',
      [
        'api',
        '-X',
        'PATCH',
        `repos/${REPO}/releases/${release.id}`,
        '-F',
        'draft=false',
        '-f',
        'make_latest=true',
      ],
      { cwd },
    );
  console.log(`release:publish: published https://github.com/${REPO}/releases/tag/${tag}`);
  return 0;
}

/** `<image>:1.2.3`, `<image>:1.2` and `<image>:latest`. */
export function imageTags(image, version) {
  const [major, minor] = parseVersion(version);
  return [`${image}:${version}`, `${image}:${major}.${minor}`, `${image}:latest`];
}

/**
 * Build both architectures from the tagged commit's tracked files and push
 * them. Needs `docker login` to the registry first (for GHCR, a token with
 * write:packages: `gh auth refresh -s write:packages`, then
 * `gh auth token | docker login ghcr.io -u <login> --password-stdin`).
 */
function pushImage(image, version, commit, cwd) {
  if (!/^[a-z0-9.-]+(?::\d+)?\/[a-z0-9._/-]+$/.test(image))
    throw new Usage(
      `--image takes a repository without a tag, e.g. ghcr.io/ocmgr/datum (got ${image})`,
    );
  const dir = mkdtempSync(join(tmpdir(), 'ocmgr-release-image-'));
  try {
    const archive = join(dir, 'source.tar');
    must('git', ['archive', '--format=tar', `--output=${archive}`, commit], { cwd });
    must('tar', ['-xf', archive, '-C', dir]);
    rmSync(archive);
    const tags = imageTags(image, version);
    console.log(`release:publish: building and pushing ${tags.join(', ')}`);
    const r = sh(
      'docker',
      [
        'buildx',
        'build',
        '--platform',
        'linux/amd64,linux/arm64',
        '--build-arg',
        `OCMGR_VERSION=v${version}`,
        '--build-arg',
        `OCMGR_REVISION=${commit}`,
        ...tags.flatMap((t) => ['-t', t]),
        '--push',
        dir,
      ],
      { cwd, stdio: 'inherit' },
    );
    if (r.status !== 0) throw new Error(`docker buildx build failed; ${image} was not pushed`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (command !== 'prepare' && command !== 'publish')
    throw new Usage(
      'usage: release-version.mjs prepare|publish [--version X.Y.Z] [--image <repo>] [--dry-run]',
    );
  const options = { command, dryRun: false, image: process.env.OCMGR_RELEASE_IMAGE || undefined };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--dry-run') options.dryRun = true;
    else if (a === '--version' && command === 'prepare') {
      options.version = rest[++i]?.replace(/^v/, '');
      parseVersion(options.version);
    } else if (a === '--commit' && command === 'publish') {
      options.commit = rest[++i];
      if (!/^[a-f0-9]{40}$/.test(options.commit ?? ''))
        throw new Usage('--commit needs a full SHA');
    } else if (a === '--image' && command === 'publish') {
      options.image = rest[++i];
      if (!options.image || options.image.startsWith('-'))
        throw new Usage('--image needs a repository');
    } else throw new Usage(`Unknown option: ${a}`);
  }
  return options;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    process.exitCode = await (options.command === 'prepare' ? prepare(options) : publish(options));
  } catch (error) {
    console.error(`release:${process.argv[2] ?? 'version'}: ${error.message}`);
    process.exitCode = error instanceof Usage ? 2 : 1;
  }
}
