import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLI_BIN } from '../../db/test/cli-build.js';
import { pieceMappings } from '../../pieces/host/src/catalogue.js';
import { locatePiece, pieceDirectory } from '../../pieces/host/src/install.js';
import { reviewedPieceLock } from '../../pieces/host/src/lockfile.js';

/** Offline installed-pin fixture: exercises the image-only inventory startup path. */
async function installedPiece(data: string) {
  const mapping = pieceMappings()[0];
  if (!mapping) throw new Error('Expected a reviewed piece');
  const root = join(data, 'pieces');
  const dir = pieceDirectory(root, mapping);
  const manifest = `node_modules/${mapping.piece.name}/package.json`;
  const files = {
    [manifest]: JSON.stringify({ ...mapping.piece, license: 'MIT' }),
    // The reviewed lock itself: an installation is only trusted at startup when
    // its lockfile is byte-for-byte the one the catalogue reviewed.
    'package-lock.json': (await reviewedPieceLock(mapping)) ?? '',
  };
  // Same sorted tree format as an installed receipt, without downloading or running a piece.
  const entries = new Map<string, string>();
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), content);
    entries.set(path, content);
    let parent = dirname(path);
    while (parent !== '.') {
      entries.set(parent, '');
      parent = dirname(parent);
    }
  }
  const hash = createHash('sha256');
  for (const [path, content] of [...entries].sort(([a], [b]) => (a < b ? -1 : 1))) {
    hash.update(`/${path}\0`);
    hash.update(content);
  }
  await writeFile(
    join(dir, '.ocmgr-piece.json'),
    JSON.stringify({
      name: mapping.piece.name,
      version: mapping.piece.version,
      integrity: mapping.piece.integrity,
      licence: 'MIT',
      treeHash: hash.digest('hex'),
      installedAt: new Date().toISOString(),
      directory: dir,
    }),
  );
  // Fail explicitly if fixture drift would silently skip the database write.
  expect((await locatePiece(mapping, [root])).installed.name).toBe(mapping.piece.name);
}

async function freePort(): Promise<number> {
  const socket = createServer();
  await new Promise<void>((resolve) => socket.listen(0, '127.0.0.1', resolve));
  const address = socket.address();
  await new Promise<void>((resolve, reject) =>
    socket.close((error) => (error ? reject(error) : resolve())),
  );
  if (!address || typeof address === 'string') throw new Error('Expected a TCP port');
  return address.port;
}

describe('real CLI serve health with an unavailable database (deploy-check)', () => {
  let root: string;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'ocmgr-serve-health-'));
    await installedPiece(join(root, 'installed'));
  });
  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  it.each(['empty', 'installed'])(
    'answers 503 and shuts down cleanly with %s pieces',
    async (kind) => {
      const port = await freePort();
      const child = spawn(
        process.execPath,
        [CLI_BIN, 'serve', '--host', '127.0.0.1', '--port', String(port), '--no-web'],
        {
          env: {
            ...process.env,
            DATABASE_URL: 'postgres://nobody@127.0.0.1:1/none',
            OCMGR_DRAIN_SECONDS: '0',
            OCMGR_AUTH_SECRET: undefined,
            OCMGR_PUBLIC_URL: undefined,
            OCMGR_BILLING: 'off',
            POLAR_ACCESS_TOKEN: undefined,
            OCMGR_PIECES_IMAGE_ONLY: undefined,
            OCMGR_DATA_DIR: join(root, kind),
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      const exited = new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', resolve);
      });
      try {
        await expect
          .poll(
            () => {
              if (child.exitCode !== null)
                throw new Error(`serve exited ${child.exitCode}: ${stderr}`);
              return stderr.includes('health:');
            },
            { timeout: 10_000 },
          )
          .toBe(true);
        for (const path of ['/healthz', '/healthz?deep=1']) {
          const response = await fetch(`http://127.0.0.1:${port}${path}`);
          expect(response.status).toBe(503);
          expect(await response.json()).toEqual({
            status: 'error',
            database: 'unreachable',
            version: expect.stringMatching(/^0\.0\.0(?:\+[a-f0-9]+)?$/),
          });
        }
        expect((await fetch(`http://127.0.0.1:${port}/openapi.json`)).status).toBe(200);
        expect(child.exitCode).toBeNull();
        if (kind === 'installed') expect(stderr).toContain('pieces: inventory sync failed');
      } finally {
        if (child.exitCode === null) child.kill('SIGTERM');
        const force = setTimeout(() => child.kill('SIGKILL'), 5000);
        try {
          await exited;
        } finally {
          clearTimeout(force);
        }
      }
      expect(child.exitCode, stderr).toBe(0);
      expect(stderr).toContain('SIGTERM: shutting down');
    },
  );
});
