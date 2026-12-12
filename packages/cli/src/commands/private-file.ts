import { randomBytes } from 'node:crypto';
import { rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { CliError } from '../errors.js';

/**
 * Write a file that may hold personal data: owner-only (0600), and never over
 * a file already there unless the caller passed `--force`.
 *
 * With `force` the content goes to a temporary file created exclusively in the
 * same directory and is renamed over the target, so the replacement is atomic
 * (a reader sees the old file or the new one, never half of either), the new
 * file is 0600 whatever the old one's mode was, and a symbolic link at the
 * path is replaced rather than followed.
 */
export async function writePrivateFile(
  path: string,
  data: string | Uint8Array,
  options: { force?: boolean } = {},
): Promise<void> {
  if (options.force !== true) {
    try {
      await writeFile(path, data, { mode: 0o600, flag: 'wx' });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST')
        throw new CliError(
          'USAGE',
          `${path} already exists; this command does not overwrite a file unless asked to.`,
          'Pass --force to replace it, or choose another --out path.',
        );
      throw err;
    }
    return;
  }
  const temporary = join(
    dirname(path),
    `.${basename(path)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );
  try {
    await writeFile(temporary, data, { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
  } catch (err) {
    await unlink(temporary).catch(() => {});
    throw err;
  }
}
