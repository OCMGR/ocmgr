import { isUtf8 } from 'node:buffer';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { CliError } from '../cli-error.js';

export async function readJsonFile(
  path: string,
  flag: string,
  max: number,
  tooLarge: string,
): Promise<unknown> {
  // A FIFO opened for reading can otherwise wait forever before we can stat it.
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new CliError('USAGE', `${flag} must be a regular JSON file.`);
    if (stat.size > max) throw new CliError('USAGE', tooLarge);
    // The file can grow after stat. Read one extra byte to detect overflow.
    const bytes = Buffer.alloc(max + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > max) throw new CliError('USAGE', tooLarge);
    const content = bytes.subarray(0, length);
    if (!isUtf8(content)) throw new CliError('USAGE', `${flag} must contain UTF-8 JSON.`);
    try {
      return JSON.parse(content.toString('utf8'));
    } catch {
      // Parser errors can include excerpts of the uploaded records.
      throw new CliError('USAGE', `${flag} is not valid JSON.`);
    }
  } finally {
    await file.close();
  }
}
