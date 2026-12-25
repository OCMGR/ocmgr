import { type ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { pieceMapping } from '../src/catalogue.js';
import { installPiece } from '../src/install.js';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));

afterEach(() => vi.useRealTimers());

async function runNpm(run: (child: ChildProcess, stderr: PassThrough) => void) {
  const root = await mkdtemp(join(tmpdir(), 'ocmgr-npm-test-'));
  try {
    vi.mocked(spawn).mockImplementationOnce(() => {
      const stderr = new PassThrough();
      const child = Object.assign(new EventEmitter() as ChildProcess, { stderr, kill: vi.fn() });
      queueMicrotask(() => run(child, stderr));
      return child;
    });
    return await installPiece(root, pieceMapping('hubspot'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

it.each([
  ['split code', ['npm error code EAC', 'CES\r\n', 'npm error code E403\n'], 'EACCES'],
  ['long output', [`npm ERR! code ENOSPC\n${'x'.repeat(5000)}`], 'ENOSPC'],
  ['embedded text', ['npm error 403 Unauthorized: npm error code BEARER_SECRET\n'], undefined],
  ['embedded code', ['rejected: npm error code ESECRET\n'], undefined],
  ['extra text', ['npm error code ESECRET is private\n'], undefined],
  ['extra certificate text', ['npm error code CERT_HAS_EXPIRED private\n'], undefined],
  ['unknown certificate', ['npm ERR! code CERT_PRIVATE\n'], undefined],
  ['non-error code', ['npm error code TOKEN\n'], undefined],
  ['long line', ['x'.repeat(5000), 'npm error code ESECRET\n', 'npm ERR! code E404'], 'E404'],
] as const)('reads only the first complete npm code line (%s)', async (_, chunks, code) => {
  await expect(
    runNpm((child, stderr) => {
      for (const chunk of chunks) stderr.write(chunk);
      child.emit('close', 1, null);
    }),
  ).rejects.toMatchObject({
    name: 'PieceInstallError',
    message: `npm could not install hubspot${code ? ` (${code})` : ''}`,
  });
});

it.each([
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
])('keeps the certificate failure %s', async (npmCode) => {
  await expect(
    runNpm((child, stderr) => {
      stderr.write(`npm error code ${npmCode}\r\n`);
      child.emit('close', 1, null);
    }),
  ).rejects.toMatchObject({ npmCode });
});

it('distinguishes a missing executable from npm reporting ENOENT', async () => {
  await expect(
    runNpm((child) => {
      child.emit('error', Object.assign(new Error('spawn failed'), { code: 'ENOENT' }));
    }),
  ).rejects.toMatchObject({ reason: 'missing' });
  await expect(
    runNpm((child, stderr) => {
      stderr.write('npm error code ENOENT');
      child.emit('close', 1, null);
    }),
  ).rejects.toMatchObject({ npmCode: 'ENOENT', reason: undefined });
});

it('keeps the signal that ended npm', async () => {
  await expect(runNpm((child) => child.emit('close', null, 'SIGTERM'))).rejects.toMatchObject({
    reason: 'SIGTERM',
  });
});

it('recognises its own five minute timeout', async () => {
  vi.useFakeTimers();
  await expect(
    runNpm((child) => {
      vi.advanceTimersByTime(300000);
      child.emit('close', null, 'SIGKILL');
    }),
  ).rejects.toMatchObject({ reason: 'timeout' });
});
