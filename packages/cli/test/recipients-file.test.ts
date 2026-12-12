import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PartialRecipientMintError, RequestRefusedError } from '@ocmgr/engine';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { commandRoot } from '../src/command-root.js';
import { registerLinks } from '../src/commands/links.js';
import { withRecipientCsvFile } from '../src/commands/recipients-file.js';
import { processIo } from '../src/output.js';

let dir: string;
let path: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ocmgr-recipient-output-'));
  path = join(dir, 'links.csv');
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('the recipients command refuses an existing output before reaching the mint', async () => {
  await writeFile(path, 'original');
  vi.stubEnv('DATABASE_URL', '');
  const errors = vi.spyOn(processIo, 'stderr').mockImplementation(() => {});
  const previous = process.exitCode;
  try {
    const command = commandRoot();
    registerLinks(command);
    await command.parseAsync(
      [
        'links',
        'recipients',
        '00000000-0000-4000-8000-000000000001',
        '--segment',
        'members',
        '--out',
        path,
        '--json',
        '--workspace',
        '00000000-0000-4000-8000-000000000002',
      ],
      { from: 'user' },
    );
    expect(errors.mock.calls.flat().join('')).toContain('already exists');
    expect(await readFile(path, 'utf8')).toBe('original');
  } finally {
    process.exitCode = previous;
  }
});

it('refuses a missing parent or a directory before generating CSV and cleans empty failed outputs', async () => {
  const mint = vi.fn(async () => {
    throw new Error('mint failed');
  });
  await expect(withRecipientCsvFile(join(path, 'missing'), false, mint)).rejects.toMatchObject({
    code: 'ENOENT',
  });
  await expect(withRecipientCsvFile(dir, true, mint)).rejects.toThrow('directory');
  expect(mint).not.toHaveBeenCalled();
  await expect(withRecipientCsvFile(path, false, mint)).rejects.toThrow('mint failed');
  expect(await readdir(dir)).toEqual([]);
});

it('publishes a private replacement after minting succeeds and keeps earlier rows recoverable on failure', async () => {
  await writeFile(path, 'original', { mode: 0o644 });
  const partial = 'member_id,url\none,https://example.test/one\n';
  const batchId = '11111111-1111-4111-8111-111111111111';
  const stopped = withRecipientCsvFile(path, true, async (append) => {
    await append(partial);
    throw new PartialRecipientMintError(
      new RequestRefusedError('CONFLICT', 'Archived.'),
      batchId,
      1,
      2,
    );
  });
  await expect(stopped).rejects.toMatchObject({
    code: 'CONFLICT',
    message: expect.stringContaining(batchId),
    hint: expect.stringContaining('private CSV'),
    details: { batchId, confirmed: 1, requested: 2, recoveryPath: expect.any(String) },
  });
  expect(await readFile(path, 'utf8')).toBe('original');
  const [recovery] = (await readdir(dir)).filter((file) => file.endsWith('.tmp'));
  if (!recovery) throw new Error('missing recovery CSV');
  expect(await readFile(join(dir, recovery), 'utf8')).toBe(partial);
  await expect(stopped).rejects.toMatchObject({ details: { recoveryPath: join(dir, recovery) } });
  expect((await stat(join(dir, recovery))).mode & 0o777).toBe(0o600);
  await withRecipientCsvFile(path, true, async (append) => {
    await append(partial);
    expect(await readFile(path, 'utf8')).toBe('original');
    await append('two,https://example.test/two\n');
    return { batchId, recipients: 2 };
  });
  expect(await readFile(path, 'utf8')).toBe(`${partial}two,https://example.test/two\n`);
  expect((await stat(path)).mode & 0o777).toBe(0o600);
});

it('retains the successful mint receipt and private file when publishing fails', async () => {
  const batchId = '11111111-1111-4111-8111-111111111111';
  const published = withRecipientCsvFile(path, true, async (append) => {
    await append('member_id,url\none,https://example.test/secret\n');
    await mkdir(path); // The destination changed while minting.
    return { batchId, recipients: 1, csv: 'https://example.test/secret' };
  });
  await expect(published).rejects.toMatchObject({
    message: expect.stringContaining(batchId),
    details: { batchId, confirmed: 1, recoveryPath: expect.any(String) },
  });
  const error = await published.catch((reason: unknown) => reason);
  expect(JSON.stringify(error)).not.toContain('https://example.test/secret');
});
