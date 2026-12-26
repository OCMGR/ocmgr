import { mkdir, open, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { ExportChunk } from '@ocmgr/engine';
import type { Output } from '../output.js';

/** Consume after each page transaction closes, honouring output backpressure. */
export async function writeExportOutput(
  chunks: AsyncIterable<ExportChunk>,
  out: Output,
  options: { file?: string; dryRun?: boolean },
) {
  let file: Awaited<ReturnType<typeof open>> | undefined;
  let created = false;
  let rows = 0,
    bytes = 0;
  try {
    if (options.file !== undefined && options.dryRun !== true) {
      await mkdir(dirname(options.file), { recursive: true, mode: 0o700 });
      file = await open(options.file, 'wx', 0o600);
      created = true;
    }
    for await (const chunk of chunks) {
      rows += chunk.rows;
      bytes += Buffer.byteLength(chunk.text);
      if (file) await file.writeFile(chunk.text);
      else if (options.file === undefined && !(await out.rawAsync(chunk.text))) break;
    }
    await file?.close();
    file = undefined;
    return { rows, bytes };
  } catch (error) {
    await file?.close().catch(() => {});
    if (created && options.file) await unlink(options.file).catch(() => {});
    throw error;
  }
}
