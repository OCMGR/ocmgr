import fs from 'node:fs/promises';
import { Readable } from 'node:stream';

export async function openThenUnlink(
  path: string,
  signal: AbortSignal,
): Promise<ReadableStream<Uint8Array> | null> {
  if (signal.aborted) {
    await fs.unlink(path);
    return null;
  }
  const file = await fs.open(path, 'r');
  try {
    await fs.unlink(path);
    if (signal.aborted) {
      await file.close();
      return null;
    }
    return Readable.toWeb(file.createReadStream({ signal })) as ReadableStream<Uint8Array>;
  } catch (error) {
    await file.close();
    throw error;
  }
}
