import { isUtf8 } from 'node:buffer';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { EXPLORE_LIMITS } from '@ocmgr/mcp';
import { CliError } from '../cli-error.js';

async function readUtf8File(
  kind: 'JSON' | 'JavaScript',
  path: string,
  flag: string,
  max: number,
  tooLarge: string,
): Promise<string> {
  // Scripts may come from a pipe: `--file /dev/stdin`, `--file <(...)`. A JSON
  // upload may not, and opening a FIFO for one could wait forever before the stat.
  const piped = kind === 'JavaScript';
  const file = await open(path, constants.O_RDONLY | (piped ? 0 : constants.O_NONBLOCK));
  try {
    const stat = await file.stat();
    if (piped ? stat.isDirectory() : !stat.isFile())
      throw new CliError('USAGE', `${flag} must be a ${piped ? '' : 'regular '}${kind} file.`);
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
    if (!isUtf8(content)) throw new CliError('USAGE', `${flag} must contain UTF-8 ${kind}.`);
    return content.toString('utf8');
  } finally {
    await file.close();
  }
}

export async function readJsonFile(
  path: string,
  flag: string,
  max: number,
  tooLarge: string,
): Promise<unknown> {
  const text = await readUtf8File('JSON', path, flag, max, tooLarge);
  try {
    return JSON.parse(text);
  } catch {
    // Parser errors can include excerpts of the uploaded records.
    throw new CliError('USAGE', `${flag} is not valid JSON.`);
  }
}

export async function scriptCode({
  code,
  file,
}: {
  code?: string;
  file?: string;
}): Promise<string> {
  if (code !== undefined && file === undefined) return code;
  if (file !== undefined && code === undefined)
    return readUtf8File(
      'JavaScript',
      file,
      '--file',
      EXPLORE_LIMITS.inputBytes,
      'Code exceeds 64 KiB.',
    );
  throw new CliError('USAGE', 'Provide exactly one of --code or --file');
}
