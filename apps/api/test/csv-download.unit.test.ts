import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openThenUnlink } from '../src/v1/csv-download.js';

let path: string;
beforeEach(async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'csv-download-'));
  path = join(dir, 'export.csv');
  await fs.writeFile(path, 'name\nGrace\n');
  return () => fs.rm(dir, { recursive: true, force: true });
});
afterEach(() => vi.restoreAllMocks());

it('closes the CSV handle when unlink fails', async () => {
  const file = await fs.open(path, 'r');
  vi.spyOn(fs, 'open').mockResolvedValueOnce(file);
  vi.spyOn(fs, 'unlink').mockRejectedValueOnce(new Error('unlink failed'));
  await expect(openThenUnlink(path, new AbortController().signal)).rejects.toThrow('unlink failed');
  expect(file.fd).toBe(-1);
});

it('removes the CSV without opening it for an already aborted request', async () => {
  const open = vi.spyOn(fs, 'open');
  expect(await openThenUnlink(path, AbortSignal.abort())).toBeNull();
  expect(open).not.toHaveBeenCalled();
  await expect(fs.stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('closes an unread CSV stream on request abort', async () => {
  const file = await fs.open(path, 'r');
  vi.spyOn(fs, 'open').mockResolvedValueOnce(file);
  const controller = new AbortController();
  const body = await openThenUnlink(path, controller.signal);
  expect(body).toBeInstanceOf(ReadableStream);
  controller.abort();
  await expect(body?.getReader().read()).rejects.toMatchObject({ name: 'AbortError' });
  await vi.waitFor(() => expect(file.fd).toBe(-1));
});
