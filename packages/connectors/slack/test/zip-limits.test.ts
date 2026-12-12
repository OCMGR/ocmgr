/**
 * The Slack export ZIP limits at their edges, and the operator's overrides.
 * The over-limit cases live in export.test.ts; these prove a value *at* each
 * limit is still read, so `>=` where `>` was meant cannot hide behind the
 * over-limit tests.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import StreamZip from 'node-stream-zip';
import { afterEach, expect, it, vi } from 'vitest';
import {
  exportLimits,
  MAX_EXPORT_DIRECTORY_BYTES,
  MAX_EXPORT_ENTRIES,
  MAX_EXPORT_ENTRY_BYTES,
  openExport,
} from '../src/zip.js';

const FIXTURE = join(import.meta.dirname, 'fixtures', 'export.zip');

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(data: Buffer): number {
  let c = 0xffffffff;
  for (const byte of data) c = (CRC_TABLE[(c ^ byte) & 0xff] as number) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

interface Entry {
  name: string;
  data?: Buffer;
  /** Bytes of central-directory comment, which pads the directory alone. */
  comment?: number;
}

/**
 * A stored (uncompressed) single-disk ZIP, with the fixed-size ZIP64 trailer
 * the reader accepts once the entry count no longer fits in 16 bits.
 */
function buildZip(entries: readonly Entry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const data = entry.data ?? Buffer.alloc(0);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(entry.comment ?? 0, 32);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name, Buffer.alloc(entry.comment ?? 0, 0x20));
    offset += 30 + name.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const zip64 = entries.length >= 0xffff;
  const trailer: Buffer[] = [];
  if (zip64) {
    const record = Buffer.alloc(56);
    record.writeUInt32LE(0x06064b50, 0);
    record.writeBigUInt64LE(44n, 4);
    record.writeUInt16LE(45, 12);
    record.writeUInt16LE(45, 14);
    record.writeBigUInt64LE(BigInt(entries.length), 24);
    record.writeBigUInt64LE(BigInt(entries.length), 32);
    record.writeBigUInt64LE(BigInt(directory.length), 40);
    record.writeBigUInt64LE(BigInt(offset), 48);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    locator.writeBigUInt64LE(BigInt(offset + directory.length), 8);
    locator.writeUInt32LE(1, 16);
    trailer.push(record, locator);
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(zip64 ? 0xffff : entries.length, 8);
  end.writeUInt16LE(zip64 ? 0xffff : entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, ...trailer, end]);
}

/** `users.json` and `count - 1` empty entries the importer does not classify. */
function withEntries(count: number): Entry[] {
  return [
    { name: 'users.json', data: Buffer.from('[]') },
    ...Array.from({ length: count - 1 }, (_, i) => ({ name: `f/${i}` })),
  ];
}

async function withZip(bytes: Buffer, run: (file: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'slack-zip-limits-'));
  try {
    const file = join(dir, 'export.zip');
    await writeFile(file, bytes);
    await run(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function opens(file: string): Promise<unknown> {
  const archive = await openExport(file);
  try {
    return await archive.readJson('users.json');
  } finally {
    await archive.close();
  }
}

it('reads an entry of exactly the byte limit, declared and streamed', async () => {
  // Valid JSON of exactly MAX_EXPORT_ENTRY_BYTES: an array padded with spaces.
  const body = Buffer.alloc(MAX_EXPORT_ENTRY_BYTES, 0x20);
  body[0] = 0x5b;
  body[body.length - 1] = 0x5d;
  const original = StreamZip.async.prototype.entries;
  vi.spyOn(StreamZip.async.prototype, 'entries').mockImplementation(async function (
    this: InstanceType<typeof StreamZip.async>,
  ) {
    const values = await original.call(this);
    const users = values['users.json'];
    if (!users) throw new Error('Missing users fixture');
    users.size = MAX_EXPORT_ENTRY_BYTES;
    return values;
  });
  vi.spyOn(StreamZip.async.prototype, 'stream').mockResolvedValue(
    Readable.from([body.subarray(0, 1024), body.subarray(1024)]),
  );
  await expect(opens(FIXTURE)).resolves.toEqual([]);
});

it('accepts a directory of exactly 100,000 entries and refuses 100,001', async () => {
  expect(MAX_EXPORT_ENTRIES).toBe(100_000);
  await withZip(buildZip(withEntries(MAX_EXPORT_ENTRIES)), async (file) => {
    await expect(opens(file)).resolves.toEqual([]);
  });
  await withZip(buildZip(withEntries(MAX_EXPORT_ENTRIES + 1)), async (file) => {
    const entries = vi.spyOn(StreamZip.async.prototype, 'entries');
    await expect(openExport(file)).rejects.toThrow('directory exceeds the resource limit');
    expect(entries).not.toHaveBeenCalled();
    // The operator's override lets the same archive through.
    vi.stubEnv('OCMGR_SLACK_EXPORT_MAX_ENTRIES', String(MAX_EXPORT_ENTRIES + 1));
    await expect(opens(file)).resolves.toEqual([]);
  });
}, 60_000);

it('accepts a central directory of exactly 32 MiB and refuses one byte more', async () => {
  // Comments stay well under node-stream-zip's read window (about a thousandth
  // of the file), which cannot hold one larger central header.
  const PAD = 16_000;
  const sized = (total: number): Entry[] => {
    const entries: Entry[] = [{ name: 'users.json', data: Buffer.from('[]') }];
    let bytes = 46 + 'users.json'.length;
    for (let i = 0; bytes < total; i++) {
      const name = `pad/${i}`;
      const fixed = 46 + name.length;
      let comment = total - bytes - fixed;
      // Leave room for one more whole entry when this one cannot take the rest.
      if (comment > PAD) comment = total - bytes - fixed - PAD < 100 ? PAD - 100 : PAD;
      if (comment < 0) throw new Error('cannot pad to the exact size');
      entries.push({ name, comment });
      bytes += 46 + name.length + comment;
    }
    return entries;
  };
  await withZip(buildZip(sized(MAX_EXPORT_DIRECTORY_BYTES)), async (file) => {
    const bytes = await readFile(file);
    const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    expect(bytes.readUInt32LE(end + 12)).toBe(MAX_EXPORT_DIRECTORY_BYTES);
    await expect(opens(file)).resolves.toEqual([]);
  });
  await withZip(buildZip(sized(MAX_EXPORT_DIRECTORY_BYTES + 1)), async (file) => {
    await expect(openExport(file)).rejects.toThrow('directory exceeds the resource limit');
  });
}, 60_000);

it('takes the entry limit from the operator, and refuses a value that is not one', async () => {
  expect(exportLimits({})).toEqual({
    maxEntryBytes: MAX_EXPORT_ENTRY_BYTES,
    maxEntries: MAX_EXPORT_ENTRIES,
  });
  expect(
    exportLimits({
      OCMGR_SLACK_EXPORT_MAX_ENTRY_BYTES: String(256 * 1024 * 1024),
      OCMGR_SLACK_EXPORT_MAX_ENTRIES: '250000',
    }),
  ).toEqual({ maxEntryBytes: 256 * 1024 * 1024, maxEntries: 250_000 });
  for (const bad of ['0', '-1', '1.5', 'lots', String(513 * 1024 * 1024)])
    expect(() => exportLimits({ OCMGR_SLACK_EXPORT_MAX_ENTRY_BYTES: bad }), bad).toThrow(
      'OCMGR_SLACK_EXPORT_MAX_ENTRY_BYTES must be an integer',
    );
  expect(() => exportLimits({ OCMGR_SLACK_EXPORT_MAX_ENTRIES: '1000001' })).toThrow(
    'OCMGR_SLACK_EXPORT_MAX_ENTRIES must be an integer',
  );
  // A lowered limit applies to the next archive opened: users.json is 2 bytes.
  await withZip(buildZip(withEntries(1)), async (file) => {
    await expect(opens(file)).resolves.toEqual([]);
    vi.stubEnv('OCMGR_SLACK_EXPORT_MAX_ENTRY_BYTES', '1');
    await expect(opens(file)).rejects.toThrow(
      /byte limit; see OCMGR_SLACK_EXPORT_MAX_ENTRY_BYTES, or use the Slack Web API connector/,
    );
  });
});
