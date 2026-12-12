/**
 * Read a Slack export ZIP entry by entry. `node-stream-zip` reads the central
 * directory once and inflates each entry on demand, so a multi-gigabyte export
 * never has to fit in memory. Exports sometimes wrap everything in one
 * top-level folder; the folder holding `users.json` is treated as the root.
 */

import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { ConnectorCheckpointError } from '@ocmgr/core';
import StreamZip from 'node-stream-zip';

/** The default per-entry limit, after decompression. */
export const MAX_EXPORT_ENTRY_BYTES = 64 * 1024 * 1024;
/** The default limit on entries in the ZIP's central directory. */
export const MAX_EXPORT_ENTRIES = 100_000;
/** Bytes of central-directory metadata; fixed, since it bounds memory before any entry is read. */
export const MAX_EXPORT_DIRECTORY_BYTES = 32 * 1024 * 1024;

/**
 * The export limits, with the operator's overrides:
 * `OCMGR_SLACK_EXPORT_MAX_ENTRY_BYTES` (1 to 512 MiB; a JSON string past that
 * cannot be decoded at all) and `OCMGR_SLACK_EXPORT_MAX_ENTRIES` (1 to
 * 1,000,000). Unset, they are the defaults above, which is what the hosted
 * instance runs. `users.json` is one entry and passes 64 MiB at around 30,000
 * members, which is the case the override exists for. The directory's 32 MiB
 * metadata budget is not configurable and still applies to a larger count.
 */
export function exportLimits(env: NodeJS.ProcessEnv = process.env): {
  maxEntryBytes: number;
  maxEntries: number;
} {
  return {
    maxEntryBytes: limitFrom(
      env,
      'OCMGR_SLACK_EXPORT_MAX_ENTRY_BYTES',
      MAX_EXPORT_ENTRY_BYTES,
      512 * 1024 * 1024,
    ),
    maxEntries: limitFrom(env, 'OCMGR_SLACK_EXPORT_MAX_ENTRIES', MAX_EXPORT_ENTRIES, 1_000_000),
  };
}

function limitFrom(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  ceiling: number,
): number {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > ceiling)
    throw new Error(`${name} must be an integer from 1 to ${ceiling}`);
  return n;
}

export type ExportFileKind = 'users' | 'channels' | 'messages' | 'dm' | 'other';

export interface ExportFile {
  /** Entry name inside the archive. */
  name: string;
  kind: ExportFileKind;
  /** Channel directory name for `messages` and `dm`. */
  channel?: string;
  /** `YYYY-MM-DD` for `messages` and `dm`. */
  day?: string;
}

export interface ExportArchive {
  root: string;
  /** Canonical path and file metadata at open; identifies a resumable input. */
  binding: string;
  /** Refuse a replacement/edit while this page was being read. */
  assertUnchanged(): Promise<void>;
  /** Sorted: users.json, channel lists, then `<channel>/<day>.json` by channel and day. */
  files: ExportFile[];
  readJson<T>(name: string): Promise<T>;
  close(): Promise<void>;
}

/**
 * `channels.json` lists public channels; `groups.json` private ones. `dms.json`
 * and `mpims.json` list conversations whose *day files* this connector skips by
 * default (see `isDirectMessageDir`). The lists carry no message content; the
 * importer uses them to resolve channel ids and visibility.
 */
const CHANNEL_LISTS = new Set(['channels.json', 'groups.json', 'mpims.json', 'dms.json']);
const DAY_FILE = /^([^/]+)\/(\d{4}-\d{2}-\d{2})\.json$/;

/**
 * A one-to-one DM directory (`D0123ABCD`) or a group DM (`mpdm-a--b--c-1`).
 * Only Business+/Enterprise exports contain these. They are private
 * correspondence rather than community activity, so the importer skips them
 * unless `includeDms` is set. This classification distinguishes them from
 * public channels.
 */
export function isDirectMessageDir(dir: string): boolean {
  return /^D[A-Z0-9]{6,}$/.test(dir) || dir.startsWith('mpdm-');
}

export function classify(root: string, entryName: string): ExportFile | null {
  if (!entryName.startsWith(root)) return null;
  const rel = entryName.slice(root.length);
  if (rel === 'users.json') return { name: entryName, kind: 'users' };
  if (CHANNEL_LISTS.has(rel)) return { name: entryName, kind: 'channels' };
  const m = DAY_FILE.exec(rel);
  if (m !== null) {
    const channel = m[1] as string;
    return {
      name: entryName,
      kind: isDirectMessageDir(channel) ? 'dm' : 'messages',
      channel,
      day: m[2] as string,
    };
  }
  if (rel.endsWith('.json')) return { name: entryName, kind: 'other' };
  return null;
}

const KIND_ORDER: Record<ExportFileKind, number> = {
  users: 0,
  channels: 1,
  messages: 2,
  dm: 3,
  other: 4,
};

export function sortFiles(files: ExportFile[]): ExportFile[] {
  return [...files].sort((a, b) => {
    if (a.kind !== b.kind) return KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
    if ((a.kind === 'messages' || a.kind === 'dm') && a.kind === b.kind) {
      const c = (a.channel as string).localeCompare(b.channel as string);
      if (c !== 0) return c;
      return (a.day as string).localeCompare(b.day as string);
    }
    return a.name.localeCompare(b.name);
  });
}

/** Find the directory prefix under which `users.json` lives ('' at the top level). */
export function findRoot(entryNames: readonly string[]): string | null {
  let best: string | null = null;
  for (const name of entryNames) {
    if (name === 'users.json' || name.endsWith('/users.json')) {
      const root = name.slice(0, name.length - 'users.json'.length);
      if (best === null || root.length < best.length) best = root;
    }
  }
  return best;
}

const ENTRY_TOO_LARGE =
  'Slack export entry exceeds the byte limit; see OCMGR_SLACK_EXPORT_MAX_ENTRY_BYTES, or use the Slack Web API connector';

/** Bound the central directory before the ZIP library materialises entry objects. */
async function checkDirectoryBudget(path: string, maxEntries: number): Promise<void> {
  const file = await open(path, 'r');
  try {
    const { size } = await file.stat();
    const read = async (length: number, position: number): Promise<Buffer> => {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await file.read(buffer, 0, length, position);
      if (bytesRead !== length) throw new Error('Invalid Slack export ZIP directory');
      return buffer;
    };
    const tail = await read(Math.min(size, 65_557), Math.max(0, size - 65_557));
    // StreamZip selects the last signature, even if it appears in a comment.
    // Reject ambiguous trailers instead of validating a different directory.
    const end = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (end < 0 || end + 22 > tail.length || end + 22 + tail.readUInt16LE(end + 20) !== tail.length)
      throw new Error('Invalid Slack export ZIP directory');
    if (
      tail.readUInt32LE(end + 4) !== 0 ||
      tail.readUInt16LE(end + 8) !== tail.readUInt16LE(end + 10)
    )
      throw new Error('Invalid Slack export ZIP directory: split archives are unsupported');
    let entries = BigInt(tail.readUInt16LE(end + 10));
    let bytes = BigInt(tail.readUInt32LE(end + 12));
    let directoryOffset = BigInt(tail.readUInt32LE(end + 16));
    let directoryEnd = BigInt(size - tail.length + end);
    if (entries === 0xffffn || bytes === 0xffffffffn || directoryOffset === 0xffffffffn) {
      const locatorPosition = size - tail.length + end - 20;
      if (locatorPosition < 0) throw new Error('Invalid Slack export ZIP64 directory');
      const locator = await read(20, locatorPosition);
      if (
        locator.readUInt32LE(0) !== 0x07064b50 ||
        locator.readUInt32LE(4) !== 0 ||
        locator.readUInt32LE(16) !== 1
      )
        throw new Error('Invalid Slack export ZIP64 directory');
      const offset = locator.readBigUInt64LE(8);
      // Fixed-size single-disk ZIP64 records only. The library searches from
      // EOF for this signature; check the same region for an ambiguous match.
      if (offset + 56n !== BigInt(locatorPosition))
        throw new Error('Invalid Slack export ZIP64 directory');
      const trailer = await read(size - Number(offset), Number(offset));
      const record = trailer.subarray(0, 56);
      if (
        trailer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x06, 0x06])) !== 0 ||
        record.readBigUInt64LE(4) !== 44n ||
        record.readUInt32LE(16) !== 0 ||
        record.readUInt32LE(20) !== 0 ||
        record.readBigUInt64LE(24) !== record.readBigUInt64LE(32)
      )
        throw new Error('Invalid Slack export ZIP64 directory');
      entries = record.readBigUInt64LE(32);
      bytes = record.readBigUInt64LE(40);
      directoryOffset = record.readBigUInt64LE(48);
      directoryEnd = offset;
    }
    if (entries > BigInt(maxEntries) || bytes > BigInt(MAX_EXPORT_DIRECTORY_BYTES))
      throw new Error(
        'Slack export ZIP directory exceeds the resource limit; see OCMGR_SLACK_EXPORT_MAX_ENTRIES',
      );
    if (directoryOffset + bytes !== directoryEnd)
      throw new Error('Invalid Slack export ZIP directory size');
    const directory = await read(Number(bytes), Number(directoryOffset));
    let position = 0;
    for (let index = 0n; index < entries; index++) {
      if (position + 46 > directory.length || directory.readUInt32LE(position) !== 0x02014b50)
        throw new Error('Invalid Slack export ZIP directory entry');
      position +=
        46 +
        directory.readUInt16LE(position + 28) +
        directory.readUInt16LE(position + 30) +
        directory.readUInt16LE(position + 32);
      if (position > directory.length) throw new Error('Invalid Slack export ZIP directory entry');
    }
    if (position !== directory.length)
      throw new Error('Invalid Slack export ZIP directory entry count');
  } finally {
    await file.close();
  }
}

async function archiveBinding(path: string): Promise<string> {
  const file = await open(path, 'r');
  try {
    const info = await file.stat({ bigint: true });
    const hash = createHash('sha256').update(
      JSON.stringify([String(info.size), String(info.mtimeMs)]),
    );
    // Bounded content identity survives chmod, restoration and relocation.
    // The tail also covers the ZIP directory for ordinary small exports.
    const buffer = Buffer.alloc(64 * 1024);
    for (const position of [0, Math.max(0, Number(info.size) - buffer.length)]) {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
      hash.update(buffer.subarray(0, bytesRead));
    }
    return hash.digest('hex');
  } finally {
    await file.close();
  }
}

export async function openExport(path: string): Promise<ExportArchive> {
  const binding = await archiveBinding(path);
  const assertUnchanged = async () => {
    if ((await archiveBinding(path)) !== binding)
      throw new ConnectorCheckpointError(
        'Slack export archive changed during the page; restart with --cursor null',
      );
  };
  const limits = exportLimits();
  await checkDirectoryBudget(path, limits.maxEntries);
  const zip = new StreamZip.async({ file: path });
  try {
    const entries = await zip.entries();
    const names = Object.values(entries)
      .filter((e) => e.isFile)
      .map((e) => e.name);
    const root = findRoot(names);
    if (root === null) {
      throw new Error(`${path} is not a Slack export: no users.json found in the archive`);
    }
    const files = sortFiles(
      names.map((n) => classify(root, n)).filter((f): f is ExportFile => f !== null),
    );
    await assertUnchanged();
    return {
      root,
      binding,
      assertUnchanged,
      files,
      async readJson<T>(name: string): Promise<T> {
        const entry = entries[name];
        if (!entry || entry.size > limits.maxEntryBytes) throw new Error(ENTRY_TOO_LARGE);
        // Entry metadata alone is not trusted: count decompressed bytes as they
        // arrive, before Buffer.concat or JSON.parse can allocate the whole bomb.
        const stream = (await zip.stream(name)) as Readable;
        const chunks: Buffer[] = [];
        let size = 0;
        try {
          for await (const chunk of stream) {
            const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            size += part.byteLength;
            if (size > limits.maxEntryBytes) throw new Error(ENTRY_TOO_LARGE);
            chunks.push(part);
          }
        } finally {
          stream.destroy();
        }
        const buf = Buffer.concat(chunks);
        // Slack writes UTF-8, but exports that have been through a Windows
        // tool come back with a BOM, which `JSON.parse` rejects.
        const text = buf.toString('utf8').replace(/^﻿/, '');
        try {
          return JSON.parse(text) as T;
        } catch {
          // JSON.parse can quote the invalid source. These errors also reach
          // import logs, so only the entry name may leave the archive reader.
          throw new Error(`${name} is not valid JSON`);
        }
      },
      close: () => zip.close(),
    };
  } catch (err) {
    await zip.close().catch(() => undefined);
    throw err;
  }
}
