/** A row offset is meaningful only within the input that produced it. */
import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { basename } from 'node:path';
import type { Catalogue } from '@ocmgr/connector-catalogue';
import type { CsvConfig } from './config.js';

export async function inputBinding(
  config: CsvConfig,
  files: readonly string[],
  catalogue: Catalogue,
): Promise<string> {
  const hash = createHash('sha256');
  const selected = config.columns
    ? new Set(config.columns.map((plan) => plan.mapping))
    : config.mapping
      ? new Set([config.mapping])
      : null;
  hash.update(
    JSON.stringify({
      mapping: config.mapping,
      columns: config.columns,
      stream: config.stream,
      delimiter: config.delimiter,
      relaxColumnCount: config.relaxColumnCount,
      mappings: [...catalogue.byId.values()]
        .filter((mapping) => (selected ? selected.has(mapping.id) : mapping.format === 'csv'))
        .sort((a, b) => a.id.localeCompare(b.id)),
    }),
  );
  // Keep the ordered filenames, but not the directory's location or inode.
  // Size, mtime and at most 128 KiB per file detect ordinary replacement/editing
  // without rereading a large import on every page. Metadata-only changes are safe.
  for (const path of files) {
    const file = await open(path, 'r');
    try {
      const info = await file.stat({ bigint: true });
      hash.update(JSON.stringify([basename(path), String(info.size), String(info.mtimeMs)]));
      const buffer = Buffer.alloc(64 * 1024);
      for (const position of [0, Math.max(0, Number(info.size) - buffer.length)]) {
        const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
        hash.update(buffer.subarray(0, bytesRead));
      }
    } finally {
      await file.close();
    }
  }
  return hash.digest('hex');
}
