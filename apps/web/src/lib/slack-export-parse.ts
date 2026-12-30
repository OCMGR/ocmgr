/** Reads a Slack export. Runs in `slack-export.worker.ts`; `slack-export.ts` is its API. */
import { Unzip, UnzipInflate } from 'fflate';

const MiB = 1024 * 1024;
const MAX_ZIP = 100 * MiB;
const MAX_EXPANDED = 256 * MiB;
const MAX_ENTRY = 64 * MiB;
/** The server's per-batch record limit (`SlackExportBatch`). Each batch is one
 * serialised commit, so fewer, larger batches import faster. */
const EXPORT_BATCH_RECORDS = 1000;
type Row = Record<string, unknown>;
export type ExportBatch = {
  batchId: string;
  observedAt: string;
  kind: 'users' | 'messages';
  usersComplete?: true;
  channel?: { id: string; name: string };
  records: Row[];
};
export type ArchiveSummary = {
  people: number;
  channels: number;
  teamId?: string;
  batchCount: number;
  observedAt: string;
};

let lastPause = 0;
/** Give the thread back at most every 30ms, without a timer per file (browsers clamp those). */
async function breathe(): Promise<void> {
  if (performance.now() - lastPause < 30) return;
  await new Promise((resolve) => setTimeout(resolve, 0));
  lastPause = performance.now();
}

async function hash(bytes: Uint8Array): Promise<string> {
  return Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>)),
    (b) => b.toString(16).padStart(2, '0'),
  ).join('');
}
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const isBot = (user: Row) => user.is_bot === true || user.id === 'USLACKBOT';

/**
 * Only users.json can say who is a bot: a `channel_join` row has no `bot_id`, and
 * `reactions[].users` is bare ids. The server filters these too, from the users
 * batches it has seen; dropping them here means they are never sent at all.
 */
function withoutBots(
  records: Row[],
  bots: ReadonlySet<unknown>,
  knownPeople: ReadonlySet<unknown>,
): Row[] {
  return records.flatMap((row): Row[] => {
    const bot = bots.has(row.user) || row.subtype === 'bot_message';
    const reactions = Array.isArray(row.reactions)
      ? row.reactions.flatMap((reaction) => {
          const users = (reaction as { users?: unknown } | null)?.users;
          if (!Array.isArray(users)) return [];
          const people = users.filter((user) => !bots.has(user));
          if (!people.length) return [];
          const data = bot ? { name: (reaction as Row).name } : (reaction as Row);
          return [{ ...data, users: people }];
        })
      : undefined;
    if (bot) {
      // Keep only what the importer needs to credit the people who reacted.
      if (!reactions?.length) return [];
      return [{ type: row.type, subtype: row.subtype, ts: row.ts, reactions }];
    }
    // The server stores bot exclusions only. Resolve human app authors here
    // while the complete roster is available.
    const humanAppPost = row.bot_id !== undefined && knownPeople.has(row.user);
    if (!reactions && !humanAppPost) return [row];
    const message: Row = { ...row, ...(reactions ? { reactions } : {}) };
    if (humanAppPost) delete message.bot_id;
    return [message];
  });
}

/** Bound actual inflated bytes as well as the advertised sizes; never extract onto disk. */
async function inflate(file: File) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const archiveHash = await hash(bytes);
  const entries = new Map<string, Uint8Array>();
  let expanded = 0;
  let count = 0;
  const unzip = new Unzip((entry) => {
    if (++count > 20_000)
      throw new Error(
        'This ZIP contains more than 20,000 files. Use the terminal import for this export; see the guide.',
      );
    if (
      entry.name.includes('\\') ||
      entry.name.split('/').some((p) => p === '..' || p === '.') ||
      entry.name.startsWith('/')
    )
      throw new Error('Invalid ZIP filename.');
    if (entries.has(entry.name)) throw new Error('This ZIP contains duplicate filenames.');
    entries.set(entry.name, new Uint8Array());
    if (!entry.name.endsWith('.json')) return;
    if ((entry.originalSize ?? 0) > MAX_ENTRY)
      throw new Error('An export file exceeds the 64 MB limit.');
    const chunks: Uint8Array[] = [];
    let size = 0;
    let done = false;
    entry.ondata = (error, data, final) => {
      if (error) throw new Error('The ZIP could not be read. Export it again from Slack.');
      size += data.length;
      expanded += data.length;
      if (size > MAX_ENTRY || expanded > MAX_EXPANDED)
        throw new Error('The expanded export is too large. See the guide for larger exports.');
      chunks.push(data);
      if (final) {
        done = true;
        const all = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          all.set(chunk, offset);
          offset += chunk.length;
        }
        chunks.length = 0;
        entries.set(entry.name, all);
      }
    };
    entry.start();
    // Completion is checked after all compressed chunks have been supplied.
    completions.push(() => done);
  });
  const completions: (() => boolean)[] = [];
  unzip.register(UnzipInflate);
  for (let offset = 0; offset < bytes.length; offset += 64 * 1024) {
    unzip.push(bytes.subarray(offset, offset + 64 * 1024), offset + 64 * 1024 >= bytes.length);
    await breathe();
  }
  if (completions.some((done) => !done()))
    throw new Error('The ZIP is incomplete. Export it again from Slack.');
  return { archiveHash, entries };
}

/** The entry is gone before its JSON is parsed: the text and its rows are never both held. */
function takeRows(
  entries: Map<string, Uint8Array>,
  path: string,
  kind: 'manifest' | 'messages' = 'manifest',
): Row[] {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(entries.get(path));
  entries.delete(path);
  let value: unknown = JSON.parse(text);
  // parseMessages treats an empty wrapper as malformed. A flat empty array is valid.
  if (kind === 'messages' && value !== null && typeof value === 'object' && 'messages' in value) {
    const { messages } = value;
    if (Array.isArray(messages) && messages.length > 0) value = messages;
  }
  if (
    !Array.isArray(value) ||
    value.some((row) => !row || typeof row !== 'object' || Array.isArray(row))
  )
    throw new Error('The export contains an invalid JSON file.');
  return value as Row[];
}

async function openArchive(file: File) {
  const { archiveHash, entries } = await inflate(file);
  const roots = [...entries.keys()]
    .filter((name) => name === 'users.json' || name.endsWith('/users.json'))
    .map((name) => name.slice(0, -'users.json'.length))
    .filter((root) => entries.has(`${root}channels.json`));
  if (roots.length !== 1)
    throw new Error('Choose a Slack export containing users.json and channels.json.');
  const root = roots[0] as string;
  const users = takeRows(entries, `${root}users.json`);
  const people = users.filter((u) => typeof u.id === 'string' && u.id.length > 0 && !isBot(u));
  const bots = new Set(['USLACKBOT', ...users.filter(isBot).map((u) => u.id)]);
  const teams = new Map<string, number>();
  for (const user of people)
    if (
      user.is_stranger !== true &&
      typeof user.team_id === 'string' &&
      /^T[A-Z0-9]+$/.test(user.team_id)
    )
      teams.set(user.team_id, (teams.get(user.team_id) ?? 0) + 1);
  const majority = [...teams].sort((a, b) => b[1] - a[1])[0];
  const teamId =
    majority && majority[1] / [...teams.values()].reduce((sum, n) => sum + n, 0) >= 0.9
      ? majority[0]
      : undefined;
  const channels = takeRows(entries, `${root}channels.json`).filter(
    (c) =>
      c.is_private !== true &&
      typeof c.id === 'string' &&
      /^C[A-Z0-9]+$/.test(c.id) &&
      typeof c.name === 'string',
  );
  return {
    archiveHash,
    entries,
    root,
    users,
    bots,
    knownPeople: new Set(people.filter((u) => u.is_bot === false).map((u) => u.id)),
    channels,
    people: people.length,
    ...(teamId ? { teamId } : {}),
  };
}

async function* userBatches(
  archiveHash: string,
  observedAt: string,
  path: string,
  records: Row[],
): AsyncGenerator<ExportBatch> {
  let batch: Row[] = [];
  let size = 0;
  let position = 0;
  const flush = async (last = false): Promise<ExportBatch> => {
    const full: ExportBatch = {
      batchId: await hash(encode([archiveHash, path, position])),
      observedAt,
      kind: 'users',
      ...(last ? { usersComplete: true as const } : {}),
      records: batch,
    };
    position += batch.length;
    batch = [];
    size = 0;
    return full;
  };
  for (const row of records) {
    const length = encode(row).length;
    if (length > 700 * 1024)
      throw new Error('An individual Slack record exceeds the upload limit.');
    if (batch.length > 0 && (batch.length === EXPORT_BATCH_RECORDS || size + length > 700 * 1024))
      yield await flush();
    batch.push(row);
    size += length + 1;
  }
  // An empty users.json still has to say the list is complete, or the server
  // refuses every message batch after it.
  yield await flush(true);
}

/**
 * Day files are packed: a channel's consecutive days share a batch until it
 * holds 1,000 records or 700 KiB. One batch per day file would make a three-year
 * export of forty channels some forty thousand deliveries of a few messages
 * each, and each delivery is one serialised commit in the workspace.
 * A batch never spans two channels, because the channel belongs to the batch.
 * Its id is its first record's file and position, so the same archive always
 * packs, and retries, the same way.
 */
async function* archiveBatches(
  archive: Awaited<ReturnType<typeof openArchive>>,
  observedAt: string,
): AsyncGenerator<ExportBatch> {
  const { archiveHash, entries, root, bots } = archive;
  yield* userBatches(archiveHash, observedAt, `${root}users.json`, archive.users);
  archive.users = [];
  const byFolder = new Map(archive.channels.map((channel) => [channel.name, channel]));
  let open:
    | {
        channel: { id: string; name: string };
        path: string;
        position: number;
        records: Row[];
        size: number;
      }
    | undefined;
  const flush = async (): Promise<ExportBatch> => {
    const full = open as NonNullable<typeof open>;
    open = undefined;
    return {
      batchId: await hash(encode([archiveHash, full.path, full.position])),
      observedAt,
      kind: 'messages',
      channel: full.channel,
      records: full.records,
    };
  };
  for (const path of [...entries.keys()].sort()) {
    await breathe();
    const parts = path.startsWith(root) ? path.slice(root.length).split('/') : [];
    const found =
      parts.length === 2 && /^\d{4}-\d{2}-\d{2}\.json$/.test(parts[1] ?? '')
        ? byFolder.get(parts[0])
        : undefined;
    if (!found) {
      entries.delete(path);
      continue;
    }
    const channel = { id: found.id as string, name: found.name as string };
    const rows = withoutBots(takeRows(entries, path, 'messages'), bots, archive.knownPeople);
    for (const [position, row] of rows.entries()) {
      const length = encode(row).length;
      if (length > 700 * 1024)
        throw new Error('An individual Slack record exceeds the upload limit.');
      if (
        open &&
        (open.channel.id !== channel.id ||
          open.records.length === EXPORT_BATCH_RECORDS ||
          open.size + length > 700 * 1024)
      )
        yield await flush();
      open ??= { channel, path, position, records: [], size: 0 };
      open.records.push(row);
      open.size += length + 1;
    }
  }
  if (open) yield await flush();
}

/** Walks every batch once and keeps none, so a bad export is refused when it is chosen. */
export async function summariseSlackArchive(file: File): Promise<ArchiveSummary> {
  if (file.size > MAX_ZIP)
    throw new Error('Choose a ZIP smaller than 100 MB. See the guide for larger exports.');
  const observedAt = new Date(Math.min(file.lastModified || Date.now(), Date.now())).toISOString();
  const archive = await openArchive(file);
  const { people, teamId } = archive;
  const channels = archive.channels.length;
  let batchCount = 0;
  let hasRecords = false;
  for await (const batch of archiveBatches(archive, observedAt)) {
    batchCount++;
    hasRecords ||= batch.records.length > 0;
  }
  if (!hasRecords) throw new Error('This export contains no people or public-channel activity.');
  return { people, channels, ...(teamId ? { teamId } : {}), batchCount, observedAt };
}

/** Reads the ZIP from its File again and parses one day file at a time. Ids are stable across calls. */
export async function* streamSlackBatches(
  file: File,
  observedAt: string,
): AsyncGenerator<ExportBatch> {
  yield* archiveBatches(await openArchive(file), observedAt);
}

export type ToArchiveWorker =
  | { kind: 'summarise'; file: File }
  | { kind: 'stream'; file: File; observedAt: string }
  | { kind: 'next' };
export type FromArchiveWorker =
  | { kind: 'summary'; summary: ArchiveSummary }
  | { kind: 'batch'; batch: ExportBatch }
  | { kind: 'done' }
  | { kind: 'failed'; message: string };

/** One reply per message. The next batch is not read until it is asked for. */
export function archiveWorkerHost(post: (message: FromArchiveWorker) => void) {
  let stream: AsyncGenerator<ExportBatch> | undefined;
  return async (message: ToArchiveWorker): Promise<void> => {
    try {
      if (message.kind === 'summarise') {
        post({ kind: 'summary', summary: await summariseSlackArchive(message.file) });
        return;
      }
      if (message.kind === 'stream') stream = streamSlackBatches(message.file, message.observedAt);
      const next = await stream?.next();
      post(next && !next.done ? { kind: 'batch', batch: next.value } : { kind: 'done' });
    } catch (error) {
      // Forward our own messages and fflate's or the JSON parser's errors
      // unchanged to the main thread.
      post({
        kind: 'failed',
        message: error instanceof Error ? error.message : 'Could not read this ZIP.',
      });
    }
  };
}
