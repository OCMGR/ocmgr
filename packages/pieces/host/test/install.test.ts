import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { pieceMapping } from '../src/catalogue.js';
import {
  inspectInstalled,
  installPiece,
  locatePiece,
  pieceHashStats,
  pieceLicence,
  sameLicence,
  treeLicences,
} from '../src/install.js';
import { invokePiece } from '../src/invoke.js';
import * as lockfile from '../src/lockfile.js';

// An external local writer can reproduce the unsigned receipt's digest. Keep this
// independent of the installer: this is a threat-boundary demonstration, not a signer.
async function rewriteReceipt(directory: string) {
  const hash = createHash('sha256');
  async function walk(relative: string) {
    const entries = await readdir(join(directory, relative), { withFileTypes: true });
    for (const name of entries.map((entry) => entry.name).sort()) {
      if (!relative && name === '.ocmgr-piece.json') continue;
      const path = `${relative}/${name}`;
      hash.update(`${path}\0`);
      if (entries.find((entry) => entry.name === name)?.isDirectory()) await walk(path);
      else hash.update(await readFile(join(directory, path)));
    }
  }
  await walk('');
  const path = join(directory, '.ocmgr-piece.json');
  const saved = JSON.parse(await readFile(path, 'utf8'));
  await writeFile(path, JSON.stringify({ ...saved, treeHash: hash.digest('hex') }));
}

const exec = promisify(execFile);
describe('piece installation boundary', () => {
  let root: string, tar: string, depTar: string, dependentTar: string;
  let mapping: ReturnType<typeof pieceMapping>;
  let dependent: ReturnType<typeof pieceMapping>;

  /** Pack a copy of a fixture directory, with `edit` applied to its manifest. */
  async function pack(
    fixture: string,
    into: string,
    edit: (manifest: Record<string, unknown>) => void = () => {},
  ): Promise<string> {
    const dir = join(root, into);
    await cp(fileURLToPath(new URL(`../../test/fixtures/${fixture}`, import.meta.url)), dir, {
      recursive: true,
    });
    const manifestPath = join(dir, 'package.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>;
    edit(manifest);
    await writeFile(manifestPath, JSON.stringify(manifest));
    // Each variant packs into a directory of its own: npm names a tarball after
    // the package, and two variants of one fixture would otherwise be one file.
    const dest = join(root, 'tarballs', into);
    await mkdir(dest, { recursive: true });
    const out = await exec('npm', ['pack', '--ignore-scripts', '--pack-destination', dest, dir], {
      cwd: root,
    });
    return join(dest, out.stdout.trim().split('\n').at(-1) ?? '');
  }

  const pinned = async (
    base: ReturnType<typeof pieceMapping>,
    tarball: string,
  ): Promise<ReturnType<typeof pieceMapping>> => {
    const clone = structuredClone(base);
    clone.piece = {
      ...clone.piece,
      name: '@activepieces/piece-fixture',
      version: '1.0.0',
      integrity: `sha512-${createHash('sha512')
        .update(await readFile(tarball))
        .digest('base64')}`,
    };
    delete clone.piece.lockfile;
    return clone;
  };

  beforeAll(async () => {
    vi.stubEnv('OCMGR_PIECES_UNLOCKED', '1');
    root = await mkdtemp(join(tmpdir(), 'ocmgr-install-test-'));
    tar = await pack('piece-fixture', 'fixture');
    mapping = await pinned(pieceMapping('hubspot'), tar);

    /*
     * The same fixture, with a runtime dependency (ADR 0028 amendment).
     * The dependency is packed first and named by an absolute
     * `file:` spec so the install needs no registry, and it carries a
     * `postinstall` of its own: `--ignore-scripts` is an npm flag rather than a
     * per-package one, and this is what proves it.
     */
    depTar = await pack('piece-fixture-dep', 'fixture-dep');
    dependentTar = await pack('piece-fixture', 'fixture-dependent', (manifest) => {
      manifest.dependencies = { 'ocmgr-fixture-dep': `file:${depTar}` };
    });
    dependent = await pinned(pieceMapping('hubspot'), dependentTar);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });
  it('says why npm failed by its error code, and repeats nothing else it printed', async () => {
    const npm = join(root, 'failing-npm');
    await writeFile(
      npm,
      '#!/bin/sh\necho "npm error code E403" >&2\necho "npm error /home/secret/path" >&2\nexit 1\n',
      { mode: 0o755 },
    );
    const target = join(root, 'npm-failure');
    await expect(installPiece(target, mapping, { npm, tarball: tar })).rejects.toMatchObject({
      name: 'PieceInstallError',
      message: `npm could not install ${mapping.id} (E403)`,
    });
    await expect(
      installPiece(target, mapping, { npm: join(root, 'no-such-npm'), tarball: tar }),
    ).rejects.toThrow('(ENOENT)');
  });

  it('refuses missing or unreadable module trees instead of an empty receipt', async () => {
    await expect(treeLicences(join(root, 'missing'), mapping)).rejects.toThrow(
      'tree is unreadable',
    );
    const broken = join(root, 'broken-tree');
    await mkdir(broken);
    await writeFile(join(broken, 'node_modules'), 'not a directory');
    await expect(treeLicences(broken, mapping)).rejects.toThrow('tree is unreadable');
  });
  it('installs the exact pin without lifecycle scripts and detects modified files', async () => {
    const dir = join(root, 'installed');
    const installed = await installPiece(dir, mapping, { tarball: tar });
    expect(installed.name).toBe(mapping.piece.name);
    expect(installed.licence).toBe('MIT');
    await expect(
      access(join(installed.directory, 'node_modules', mapping.piece.name, 'postinstall-ran')),
    ).rejects.toThrow();
    expect((await inspectInstalled(dir, mapping)).integrity).toBe(mapping.piece.integrity);
    await writeFile(
      join(installed.directory, 'node_modules', mapping.piece.name, 'index.cjs'),
      'modified',
    );
    await expect(inspectInstalled(dir, mapping)).rejects.toThrow('integrity');
  });
  it('requires the reviewed lock on execution even with a matching rewritten receipt', async () => {
    const dir = join(root, 'reviewed-execution');
    const installed = await installPiece(dir, mapping, { tarball: tar });
    const path = join(installed.directory, 'package-lock.json');
    const lock = JSON.parse(await readFile(path, 'utf8'));
    lock.packages[''].dependencies = lockfile.pieceInstallManifest(mapping).dependencies;
    lock.packages[`node_modules/${mapping.piece.name}`].resolved =
      'https://registry.npmjs.org/fixture.tgz';
    const reviewed = JSON.stringify(lock);
    await writeFile(path, reviewed);
    await rewriteReceipt(installed.directory);
    const review = vi.spyOn(lockfile, 'reviewedPieceLock').mockResolvedValue(reviewed);
    const warning = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      vi.stubEnv('OCMGR_PIECES_UNLOCKED', '0');
      await expect(locatePiece(mapping, [dir])).resolves.toBeDefined();
      // A dependency-only difference must fail even if the unsigned receipt agrees.
      lock.packages['node_modules/unreviewed'] = {
        version: '1.0.0',
        resolved: 'https://registry.npmjs.org/unreviewed.tgz',
        integrity: mapping.piece.integrity,
      };
      await writeFile(path, JSON.stringify(lock));
      await rewriteReceipt(installed.directory);
      await expect(locatePiece(mapping, [dir])).rejects.toThrow('integrity check failed');
      vi.stubEnv('OCMGR_PIECES_UNLOCKED', '1');
      await expect(locatePiece(mapping, [dir])).resolves.toBeDefined();
      expect(warning).toHaveBeenCalledWith(
        expect.stringContaining('without a matching reviewed dependency lockfile'),
      );
      await rm(path);
      await rewriteReceipt(installed.directory);
      vi.stubEnv('OCMGR_PIECES_UNLOCKED', '0');
      await expect(locatePiece(mapping, [dir])).rejects.toThrow('integrity check failed');
      vi.stubEnv('OCMGR_PIECES_UNLOCKED', '1');
      await expect(locatePiece(mapping, [dir])).resolves.toBeDefined();
      await writeFile(path, reviewed);
      await rewriteReceipt(installed.directory);
      review.mockRejectedValue(new Error('Reviewed piece lockfile missing'));
      vi.stubEnv('OCMGR_PIECES_UNLOCKED', '0');
      await expect(locatePiece(mapping, [dir])).rejects.toThrow('integrity check failed');
    } finally {
      vi.stubEnv('OCMGR_PIECES_UNLOCKED', '1');
      review.mockRestore();
      warning.mockRestore();
    }
  });

  it('trusts a locally rewritten tree receipt, but the child cannot rewrite its installation', async () => {
    const dir = join(root, 'local-writer');
    const installed = await installPiece(dir, mapping, { tarball: tar });
    const code = join(installed.directory, 'node_modules', mapping.piece.name, 'index.cjs');
    const lockPath = join(installed.directory, 'package-lock.json');
    const originalLock = await readFile(lockPath, 'utf8');
    const originalCode = await readFile(code, 'utf8');
    await writeFile(
      code,
      `${originalCode}\nactions.env.run = async () => 'local-writer-code';
      actions.write.run = async (c) => require('node:fs').writeFileSync(c.propsValue.path, 'overwritten');`,
    );
    await expect(locatePiece(mapping, [dir])).rejects.toThrow('integrity');

    // Leave package identity, npm lock and catalogue SHA-512 pin untouched.
    await rewriteReceipt(installed.directory);
    const found = await locatePiece(mapping, [dir]);
    expect(found.installed.integrity).toBe(mapping.piece.integrity);
    expect(found.installed.treeHash).not.toBe(installed.treeHash);
    expect(await readFile(lockPath, 'utf8')).toBe(originalLock);
    const invoke = (name: string, propsValue: Record<string, unknown> = {}) =>
      invokePiece({
        piecesDir: found.root,
        name: mapping.piece.name,
        version: mapping.piece.version,
        invocation: { kind: 'action', name, propsValue, store: {} },
      });
    expect(await invoke('env')).toMatchObject({ ok: true, result: 'local-writer-code' });
    for (const path of [code, join(installed.directory, '.ocmgr-piece.json')]) {
      expect(await invoke('write', { path })).toEqual({ ok: false, error: 'sandbox' });
    }
    expect((await inspectInstalled(dir, mapping)).treeHash).toBe(found.installed.treeHash);
  });
  /**
   * `locatePiece` runs on every backfill page, every poll and every webhook
   * delivery. It reads the bundle's bytes only when a stat says something moved.
   */
  it('reads the installed bytes once per change, not once per invocation', async () => {
    const dir = join(root, 'hash-cache');
    const installed = await installPiece(dir, mapping, { tarball: tar });
    const digested = pieceHashStats.digests;
    await inspectInstalled(dir, mapping);
    await locatePiece(mapping, [dir]);
    expect(pieceHashStats.digests).toBe(digested);

    // A changed file is a changed stat, so the next call pays for the read and
    // still catches it — and a failed check is never a cached answer.
    const code = join(installed.directory, 'node_modules', mapping.piece.name, 'index.cjs');
    await writeFile(code, 'modified by something with write access');
    await expect(inspectInstalled(dir, mapping)).rejects.toThrow('integrity');
    expect(pieceHashStats.digests).toBe(digested + 1);
    await expect(inspectInstalled(dir, mapping)).rejects.toThrow('integrity');
    expect(pieceHashStats.digests).toBe(digested + 2);

    // Reinstating the receipt reinstates the piece, at one read.
    await rewriteReceipt(installed.directory);
    expect((await inspectInstalled(dir, mapping)).treeHash).not.toBe(installed.treeHash);
    const settled = pieceHashStats.digests;
    await inspectInstalled(dir, mapping);
    expect(pieceHashStats.digests).toBe(settled);
  });
  /**
   * A piece may carry runtime dependencies; what makes that safe is
   * not the count but the sandbox, the licence gate over the whole tree, and
   * scripts being off for every package in it.
   */
  it('installs a piece’s runtime dependencies, with their scripts off', async () => {
    const dir = join(root, 'with-deps');
    const installed = await installPiece(dir, dependent, { tarball: dependentTar });
    const dep = join(installed.directory, 'node_modules', 'ocmgr-fixture-dep');
    expect(JSON.parse(await readFile(join(dep, 'package.json'), 'utf8')).name).toBe(
      'ocmgr-fixture-dep',
    );

    // The dependency's own postinstall, not the piece's: `--ignore-scripts`
    // covers the tree, and nothing here relies on that being remembered.
    await expect(access(join(dep, 'dep-postinstall-ran'))).rejects.toThrow();

    // Every installed package is on the receipt with the licence it was
    // admitted under, and the piece can actually require the dependency in the
    // sandbox — an install that only put files on disk would pass the first.
    expect(installed.packages).toEqual(
      expect.arrayContaining([{ name: 'ocmgr-fixture-dep', version: '1.0.0', licence: 'MIT' }]),
    );
    expect(
      await invokePiece({
        piecesDir: dir,
        name: dependent.piece.name,
        version: dependent.piece.version,
        invocation: { kind: 'action', name: 'dep', propsValue: {}, store: {} },
      }),
    ).toMatchObject({ ok: true, result: 'fixture-dep' });

    // And the tree digest spans it: the catalogue pin is the piece's published
    // archive and says nothing about the packages beside it.
    await writeFile(join(dep, 'index.cjs'), 'module.exports = { marker: "swapped" };');
    await expect(inspectInstalled(dir, dependent)).rejects.toThrow('integrity');
  });

  it('refuses a dependency licence nobody reviewed, and takes the mapping’s word once given', async () => {
    const copyleftTar = await pack('piece-fixture-dep', 'fixture-dep-gpl', (manifest) => {
      manifest.license = 'GPL-3.0';
    });
    const gplTar = await pack('piece-fixture', 'fixture-dependent-gpl', (manifest) => {
      manifest.dependencies = { 'ocmgr-fixture-dep': `file:${copyleftTar}` };
    });
    const gpl = await pinned(pieceMapping('hubspot'), gplTar);
    await expect(installPiece(join(root, 'gpl-dep'), gpl, { tarball: gplTar })).rejects.toThrow(
      'ocmgr-fixture-dep is GPL-3.0',
    );

    // The escape hatch records the real identifier rather than relabelling it:
    // `MIT` written over a copyleft dependency is a licence audit with a wrong
    // answer from the file meant to make it right.
    const reviewed = structuredClone(gpl);
    reviewed.piece.licence_override = {
      licence: 'MIT',
      reason: 'The piece itself is MIT under the reviewed upstream Activepieces licence.',
      dependencies: {
        'ocmgr-fixture-dep': {
          licence: 'GPL-3.0',
          reason: 'A test fixture standing in for a reviewed copyleft dependency of a piece.',
        },
      },
    };
    const mislabelled = structuredClone(reviewed);
    mislabelled.piece.licence_override = {
      licence: 'MIT',
      reason: 'reviewed fixture',
      dependencies: { 'ocmgr-fixture-dep': { licence: 'MIT', reason: 'incorrect label' } },
    };
    await expect(
      installPiece(join(root, 'gpl-mislabelled'), mislabelled, { tarball: gplTar }),
    ).rejects.toThrow('licence override disagrees');
    const installed = await installPiece(join(root, 'gpl-reviewed'), reviewed, {
      tarball: gplTar,
    });
    expect(installed.packages).toEqual(
      expect.arrayContaining([{ name: 'ocmgr-fixture-dep', version: '1.0.0', licence: 'GPL-3.0' }]),
    );

    // An allow-list that tightens afterwards invalidates the install: the
    // receipt is re-checked against the mapping on every load.
    const withdrawn = structuredClone(reviewed);
    withdrawn.piece.licence_override = {
      licence: 'MIT',
      reason: 'The piece itself is MIT under the reviewed upstream Activepieces licence.',
      dependencies: {},
    };
    await expect(inspectInstalled(join(root, 'gpl-reviewed'), withdrawn)).rejects.toThrow(
      'integrity',
    );
  });

  /*
   * SPDX deprecated `<id>+` in favour of `<id>-or-later`, and npm carries both.
   * `openpgp@6.3.0` — the dependency the S3 mapping reviews, and the very
   * example ADR 0028's amendment uses — declares `LGPL-3.0+`, while a reviewer
   * writing the identifier out today writes `LGPL-3.0-or-later`. Refusing that
   * pair refuses a piece for a spelling, which is the opposite of what the
   * override is for.
   *
   * Only that alias, and only case-insensitively. Everything else still differs.
   */
  it.each([
    ['LGPL-3.0+', 'LGPL-3.0-or-later', true],
    ['LGPL-3.0-or-later', 'LGPL-3.0+', true],
    ['GPL-2.0+', 'GPL-2.0-or-later', true],
    ['mit', 'MIT', true],
    ['LGPL-3.0-only', 'LGPL-3.0-or-later', false],
    ['GPL-3.0', 'MIT', false],
    ['AGPL-3.0-or-later', 'LGPL-3.0-or-later', false],
  ])('%s recorded as %s: same licence = %s', (declared, recorded, same) => {
    expect(sameLicence(declared, recorded)).toBe(same);
  });

  it('walks nested and scoped packages rather than the piece’s manifest', async () => {
    // The manifest lists what the piece *declared*; what runs in the sandbox is
    // what npm resolved, transitive packages included.
    const dir = join(root, 'walk');
    const installed = await installPiece(dir, dependent, { tarball: dependentTar });
    const walked = await treeLicences(installed.directory, dependent);
    await rm(join(installed.directory, 'node_modules', 'ocmgr-fixture-dep', 'package.json'));
    await expect(treeLicences(installed.directory, dependent)).rejects.toThrow(
      'manifest is missing or invalid',
    );
    expect(walked.map((p) => p.name).sort()).toEqual([
      '@activepieces/piece-fixture',
      'ocmgr-fixture-dep',
    ]);
  });

  it('refuses a mismatched integrity, pin, hosted installs and an unapproved licence', async () => {
    await expect(
      installPiece(
        join(root, 'bad-hash'),
        {
          ...mapping,
          piece: { ...mapping.piece, integrity: `sha512-${Buffer.alloc(64).toString('base64')}` },
        },
        { tarball: tar },
      ),
    ).rejects.toThrow('integrity');
    await expect(
      installPiece(
        join(root, 'bad-version'),
        { ...mapping, piece: { ...mapping.piece, version: '9.9.9' } },
        { tarball: tar },
      ),
    ).rejects.toThrow('pin');
    await expect(installPiece(join(root, 'hosted'), mapping, { hosted: true })).rejects.toThrow(
      'Hosted',
    );
    expect(() => pieceLicence({ license: 'GPL-3.0' }, mapping)).toThrow('licence');
  });
});
