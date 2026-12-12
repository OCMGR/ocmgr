import { randomUUID } from 'node:crypto';
import { lstat, open, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { CliError, toCliError } from '../errors.js';

/** Reserve output before minting. A forced replacement publishes only after all chunks commit. */
export async function withRecipientCsvFile<T extends { batchId: string; recipients: number }>(
  path: string,
  force: boolean,
  mint: (writeCsv: (chunk: string) => Promise<void>) => Promise<T>,
): Promise<T> {
  if (force) {
    const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (existing?.isDirectory())
      throw new CliError('USAGE', `${path} is a directory. Choose a CSV file.`);
  }
  const output = force ? join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`) : path;
  const file = await open(output, 'wx', 0o600).catch((error: NodeJS.ErrnoException) => {
    if (!force && error.code === 'EEXIST') {
      throw new CliError(
        'USAGE',
        `${path} already exists.`,
        'Pass --force to replace it, or choose another --out path.',
      );
    }
    throw error;
  });
  const owned = await file.stat();
  let saved = 0;
  let completed: T | undefined;
  try {
    completed = await mint(async (chunk) => {
      await file.writeFile(chunk);
      await file.sync();
      saved += Buffer.byteLength(chunk);
    });
    await file.close();
    if (force) await rename(output, path);
    return completed;
  } catch (error) {
    if (saved > 0) {
      // Drop any tail left by a failed write. A lost database COMMIT reply can
      // leave the last fully written batch's status unknown, so retain its CSV.
      await file.truncate(saved).catch(() => {});
      await file.close().catch(() => {});
      const cause = toCliError(error);
      const receipt = completed
        ? `Recipient mint ${completed.batchId} completed with ${completed.recipients} links confirmed. `
        : '';
      const recovery = `The private CSV at ${output} contains ${saved} bytes of completed writes. Check the mint audit before sending its links.`;
      throw new CliError(
        cause.code,
        `The recipient export did not finish: ${receipt}${cause.message}`,
        [recovery, cause.hint].filter(Boolean).join(' '),
        {
          ...(completed && { batchId: completed.batchId, confirmed: completed.recipients }),
          ...(typeof cause.details === 'object' && cause.details),
          recoveryPath: output,
        },
      );
    }
    await file.close().catch(() => {});
    const current = await lstat(output).catch(() => null);
    if (current?.dev === owned.dev && current.ino === owned.ino) await unlink(output);
    throw error;
  }
}
