import { PassThrough, Writable } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { type S3Target, uploadFile } from '../src/commands/backup-s3.js';

const { createReadStream, request } = vi.hoisted(() => ({
  createReadStream: vi.fn(),
  request: vi.fn(),
}));
vi.mock('node:fs', () => ({ createReadStream, createWriteStream: vi.fn() }));
vi.mock('node:http', () => ({ request }));
vi.mock('node:https', () => ({ request }));
vi.mock('../src/errors.js', () => ({ CliError: class extends Error {} }));

const target: S3Target = {
  bucket: 'backups',
  prefix: '',
  endpoint: 'http://storage.invalid',
  region: 'auto',
  accessKeyId: 'test',
  secretAccessKey: 'test',
  sessionToken: null,
};
const upload = () =>
  uploadFile(target, 'backup.dump', '/backup.dump', { bytes: 1, sha256: '0'.repeat(64) });
const destination = () => new Writable({ write: (_chunk, _encoding, callback) => callback() });

afterEach(() => vi.resetAllMocks());

it('rejects a local file error through the upload promise and closes the request', async () => {
  const source = new PassThrough();
  const req = destination();
  createReadStream.mockReturnValue(source);
  request.mockReturnValue(req);
  const work = upload();
  const failure = Object.assign(new Error('local disk read failed'), { code: 'EIO' });
  const rejected = expect(work).rejects.toBe(failure);
  // ReadStream emits this when opening or reading the dump fails. It must
  // reach the upload caller instead of an uncaught process-wide exception.
  expect(() => source.emit('error', failure)).not.toThrow();
  await rejected;
  expect(source.destroyed).toBe(true);
  expect(req.destroyed).toBe(true);
});

it('closes each local file on a socket failure and reopens it for the retry', async () => {
  const sources: PassThrough[] = [];
  createReadStream.mockImplementation(() => {
    const source = new PassThrough();
    sources.push(source);
    return source;
  });
  request.mockImplementation(() => {
    const req = destination();
    const code = request.mock.calls.length === 1 ? 'ECONNRESET' : 'EACCES';
    queueMicrotask(() => req.destroy(Object.assign(new Error('socket failed'), { code })));
    return req;
  });
  await expect(upload()).rejects.toMatchObject({ code: 'EACCES' });
  expect(createReadStream).toHaveBeenCalledTimes(2);
  expect(sources.every((source) => source.destroyed)).toBe(true);
});
