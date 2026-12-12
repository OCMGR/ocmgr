import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import {
  getSmallObject,
  type S3Target,
  s3Request,
} from '../../../packages/cli/src/commands/backup-s3.js';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('node:https', () => ({ request }));
const target: S3Target = {
  endpoint: 'https://catalog.invalid',
  bucket: 'bucket',
  prefix: 'base',
  region: 'auto',
  accessKeyId: 'key-canary',
  secretAccessKey: 'secret-canary',
  sessionToken: null,
};

afterEach(() => request.mockReset());

function reply(status: number, body: string, location?: string) {
  request.mockImplementation((_options, callback) => {
    const req = new EventEmitter() as EventEmitter & {
      end: () => void;
      destroy: (error: Error) => void;
    };
    req.destroy = (error) => req.emit('error', error);
    req.end = () => {
      const res = Object.assign(new PassThrough(), { statusCode: status, headers: { location } });
      callback(res);
      res.end(body);
    };
    return req;
  });
}

it('bounds actual buffered object bytes and sanitizes overflow errors', async () => {
  reply(200, 'x'.repeat(65_537));
  await expect(
    getSmallObject(target, 'base/id/backup.info', new AbortController().signal, 65_536),
  ).rejects.toThrow('The catalog object could not be read');
  expect(request).toHaveBeenCalledOnce();
  reply(200, 'x'.repeat(65_536));
  expect(
    (await getSmallObject(target, 'base/id/backup.info', new AbortController().signal, 65_536))
      .length,
  ).toBe(65_536);
});

it('never follows a redirect or returns provider credential echoes in errors', async () => {
  reply(302, `${target.accessKeyId} ${target.secretAccessKey}`, 'https://other.invalid/');
  await expect(
    getSmallObject(target, 'base/id/backup.info', new AbortController().signal, 65_536),
  ).rejects.toThrow('The catalog object could not be read');
  expect(request).toHaveBeenCalledOnce();
  expect(request.mock.calls[0]?.[0]).toMatchObject({
    hostname: 'catalog.invalid',
    path: '/bucket/base/id/backup.info',
    method: 'GET',
  });
});

it('passes the shared AbortSignal to the socket and aborts retry waits', async () => {
  const controller = new AbortController();
  reply(503, 'temporary failure');
  const reading = s3Request(target, {
    method: 'GET',
    key: '',
    payloadSha256: '',
    signal: controller.signal,
  });
  // Let the first response reach the retry wait before cancelling it.
  await new Promise((resolve) => setImmediate(resolve));
  expect(request).toHaveBeenCalledOnce();
  expect(request.mock.calls[0]?.[0].signal).toBe(controller.signal);
  controller.abort();
  await expect(reading).rejects.toMatchObject({ name: 'AbortError' });
  expect(request).toHaveBeenCalledOnce();
});

it('does not open a socket after the shared deadline has expired', async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(
    s3Request(target, { method: 'GET', key: '', payloadSha256: '', signal: controller.signal }),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(request).not.toHaveBeenCalled();
});

it('preserves the existing default listing limit and diagnostic', async () => {
  reply(200, 'x'.repeat(8 * 1024 * 1024 + 1));
  await expect(s3Request(target, { method: 'GET', key: '', payloadSha256: '' })).rejects.toThrow(
    'exceeds 8 MiB',
  );
});
