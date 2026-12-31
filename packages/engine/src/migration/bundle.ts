import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parse } from 'csv-parse';
import { z } from 'zod';
import { MigrationSourceError } from '../errors.js';
import { normalizeMigrationRecord } from './normalize.js';
import {
  MigrationBundleManifest,
  type MigrationDataset,
  type MigrationPage,
  MigrationRecord,
  type MigrationSource,
} from './types.js';

const cursorShape = z.strictObject({
  bundle: z.string(),
  file: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  row: z.number().int().nonnegative(),
});
const MAX_RECORD = 1024 * 1024;
/**
 * A JSONL line that is not JSON. It is one bad record, rejected and counted
 * like any record that fails its schema. A raw SyntaxError out of the
 * generator would abort the whole bundle's import at that line.
 */
const MALFORMED = Symbol('malformed JSONL line');
const parseLine = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return MALFORMED;
  }
};
/**
 * A UTF-8 byte-order mark is not part of the first record: a file saved by an
 * editor or a spreadsheet tool that writes one would otherwise have an
 * unparseable first JSONL line or CLI JSON file. The CSV parser drops it (`bom`).
 */
const withoutBom = (text: string): string => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
/** What is wrong with the bundle, naming its own files and never their contents. */
const badBundle = (problem: string) => new MigrationSourceError('contract', 0, problem);
/**
 * A whole JSON file of the bundle's own — the manifest, or a CLI JSON page.
 * Unlike a JSONL line there is no record to reject on its own: a file that is
 * not JSON breaks the bundle's contract. A bare `SyntaxError` would be
 * classified INTERNAL ("a bug in ocmgr") for an operator's truncated file.
 */
const parseJsonFile = (text: string, name: string): unknown => {
  try {
    return JSON.parse(withoutBom(text)) as unknown;
  } catch {
    throw badBundle(`${name} is not valid JSON.`);
  }
};
/** Read a bounded line at a time, tracking bytes rather than UTF-16 character offsets. */
async function* lines(path: string, start: number) {
  const stream = createReadStream(path, { start, highWaterMark: 64 * 1024 });
  let pending = Buffer.alloc(0),
    offset = start,
    // Only the file's first line can begin with one; a resumed read starts past it.
    first = start === 0;
  const text = (bytes: Buffer): string => {
    const value = bytes.toString('utf8');
    if (!first) return value;
    first = false;
    return withoutBom(value);
  };
  try {
    for await (const chunk of stream) {
      pending = Buffer.concat([pending, chunk as Buffer]);
      for (;;) {
        const newline = pending.indexOf(10);
        if (newline < 0) break;
        if (newline > MAX_RECORD) throw new MigrationSourceError('contract');
        const line = text(pending.subarray(0, newline));
        offset += newline + 1;
        pending = pending.subarray(newline + 1);
        if (line.trim()) yield { value: parseLine(line), offset };
      }
      if (pending.length > MAX_RECORD) throw new MigrationSourceError('contract');
    }
    // The last line, unterminated, is skipped when blank exactly as the lines
    // above are: trailing whitespace after the final newline is not a record,
    // counting it would fail the manifest's record count for the file.
    const tail = text(pending);
    if (tail.trim())
      yield {
        value: parseLine(tail),
        offset: offset + pending.length,
      };
  } finally {
    stream.destroy();
  }
}
/**
 * Pipe a file into a CSV parser. `pipe` does not forward the source's errors,
 * so a file that cannot be opened or read would be an unhandled 'error' event
 * (a crashed serve or worker) while the parser waited forever; it is handed to
 * the parser instead, which rejects the iteration reading it.
 */
function parseFile(stream: ReturnType<typeof createReadStream>, parser: ReturnType<typeof parse>) {
  stream.on('error', (error) => parser.destroy(error));
  return stream.pipe(parser);
}
async function headers(path: string): Promise<string[]> {
  const stream = createReadStream(path);
  const parser = parseFile(stream, parse({ to: 1, bom: true, max_record_size: MAX_RECORD }));
  try {
    for await (const row of parser) return row as string[];
  } finally {
    parser.destroy();
    stream.destroy();
  }
  throw new MigrationSourceError('contract');
}
async function* csvRows(path: string, start: number) {
  // The header comes first: a stream opened before it would have no reader,
  // and nothing listening for its errors, while the header was read.
  const columns = start ? await headers(path) : true;
  const stream = createReadStream(path, { start });
  const parser = parseFile(
    stream,
    parse({
      columns,
      bom: start === 0,
      info: true,
      skip_empty_lines: true,
      max_record_size: MAX_RECORD,
    }),
  );
  try {
    for await (const item of parser) {
      const r = item as { record: unknown; info: { bytes: number } };
      yield { value: r.record, offset: start + r.info.bytes };
    }
  } finally {
    parser.destroy();
    stream.destroy();
  }
}

/** Local operator file access only. Never expose directory paths as hosted tool input. */
export async function openMigrationBundle(
  directory: string,
): Promise<MigrationSource & { manifest: MigrationBundleManifest; digest: string }> {
  const root = await realpath(directory);
  const manifestPath = join(root, 'manifest.json');
  if ((await lstat(manifestPath)).size > 4 * 1024 * 1024)
    throw badBundle('manifest.json is larger than 4 MiB.');
  const manifest = MigrationBundleManifest.parse(
    parseJsonFile(await readFile(manifestPath, 'utf8'), 'manifest.json'),
  );
  const digest = createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
  const paths = new Map<string, string>();
  const signatures = new Map<string, string>();
  for (const file of manifest.files) {
    if (paths.has(file.name)) throw badBundle(`manifest.json lists ${file.name} twice.`);
    if (!file.complete)
      throw badBundle(`manifest.json says ${file.name} is not complete. Export the whole file.`);
    const path = resolve(root, file.name),
      stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || (await realpath(path)) !== path)
      throw badBundle(`${file.name} is not an ordinary file in the bundle directory.`);
    if (file.dialect === 's3') {
      const marker = await lstat(join(root, '_completion_marker_')).catch(() => null);
      if (!marker?.isFile() || marker.isSymbolicLink())
        throw badBundle(
          'The S3 export has no _completion_marker_ file, so it may be unfinished. Copy the whole export.',
        );
    }
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    if (hash.digest('hex') !== file.sha256)
      throw badBundle(`${file.name} does not match its sha256 in manifest.json.`);
    paths.set(file.name, path);
    signatures.set(file.name, [stat.size, stat.mtimeMs, stat.ino].join(':'));
  }
  return {
    transport: 'bundle',
    manifest,
    digest,
    async workspace() {
      return manifest.sourceWorkspace;
    },
    async capabilities() {
      return Object.fromEntries(manifest.files.map((f) => [f.dataset, []]));
    },
    async page(dataset: MigrationDataset, cursor: string | null): Promise<MigrationPage> {
      let state = cursor
        ? cursorShape.parse(JSON.parse(cursor))
        : { bundle: digest, file: 0, offset: 0, row: 0 };
      if (state.bundle !== digest) throw new MigrationSourceError('contract');
      const files = manifest.files.filter((f) => f.dataset === dataset);
      if (!files.length) throw new MigrationSourceError('contract');
      const records: MigrationRecord[] = [];
      const columnWarnings = new Set<string>();
      let rejected = 0;
      for (; state.file < files.length; ) {
        const file = files[state.file];
        if (!file) break;
        const path = paths.get(file.name) as string;
        const stat = await lstat(path);
        if (
          !stat.isFile() ||
          stat.isSymbolicLink() ||
          [stat.size, stat.mtimeMs, stat.ino].join(':') !== signatures.get(file.name)
        )
          throw badBundle(`${file.name} changed while it was being read.`);
        let rows: AsyncIterable<{ value: unknown; offset: number }>;
        if (file.format === 'cli-json') {
          if (stat.size > 16 * 1024 * 1024) throw badBundle(`${file.name} is larger than 16 MiB.`);
          const data = z
            .object({
              records: z.array(z.unknown()).max(1000),
              nextCursor: z.string().nullable().optional(),
              truncated: z.boolean().optional(),
            })
            .parse(parseJsonFile(await readFile(path, 'utf8'), file.name));
          if (data.nextCursor || data.truncated)
            throw badBundle(`${file.name} is only one page of a longer result. Export every page.`);
          const start = state.row;
          rows = (async function* () {
            for (let i = start; i < data.records.length; i++)
              yield { value: data.records[i], offset: i + 1 };
          })();
        } else
          rows = file.format === 'csv' ? csvRows(path, state.offset) : lines(path, state.offset);
        let exhausted = true;
        for await (const row of rows) {
          state.row++;
          state.offset = row.offset;
          try {
            if (row.value === MALFORMED) throw new MigrationSourceError('contract');
            const record =
              file.dialect === 'normalized'
                ? MigrationRecord.parse(row.value)
                : normalizeMigrationRecord(row.value, {
                    dataset,
                    dialect: file.dialect,
                    extractedAt: manifest.extractedAt,
                    fallbackId: `bundle:${digest}:${file.name}:${state.row}`,
                    ...(file.segment ? { segment: file.segment } : {}),
                    customColumns: file.customColumns,
                    columnWarnings,
                  });
            if (record.dataset !== dataset) throw new MigrationSourceError('contract');
            records.push(record);
          } catch {
            rejected++;
          }
          if (records.length + rejected >= 500) {
            exhausted = false;
            break;
          }
        }
        if (exhausted) {
          if (file.records !== undefined && state.row !== file.records)
            throw badBundle(
              `${file.name} holds ${state.row} records and manifest.json says ${file.records}.`,
            );
          state = { bundle: digest, file: state.file + 1, offset: 0, row: 0 };
        }
        if (records.length + rejected >= 500) break;
      }
      const total = files.every((f) => f.records !== undefined)
        ? files.reduce((n, f) => n + (f.records ?? 0), 0)
        : null;
      return {
        records,
        rejected,
        total,
        nextCursor: state.file < files.length ? JSON.stringify(state) : null,
        warnings: manifest.coverage
          .filter((c) => c.dataset === dataset && !c.complete)
          .map((c) => c.note)
          .concat([...columnWarnings]),
      };
    },
  };
}
