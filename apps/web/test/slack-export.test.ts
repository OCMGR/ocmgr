import { File as NodeFile } from 'node:buffer';
import { webcrypto } from 'node:crypto';
import { beforeAll } from 'vitest';

beforeAll(() => {
  Object.defineProperty(globalThis.crypto, 'subtle', {
    configurable: true,
    value: webcrypto.subtle,
  });
});

import { strToU8, zipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ExportBatch, readSlackArchive, type SlackArchive } from '../src/lib/slack-export.js';
import {
  archiveWorkerHost,
  type FromArchiveWorker,
  type ToArchiveWorker,
} from '../src/lib/slack-export-parse.js';

async function collect(parsed: SlackArchive) {
  const batches: ExportBatch[] = [];
  for await (const batch of parsed.batches()) batches.push(batch);
  return batches;
}

function archive(files: Record<string, unknown>) {
  return new NodeFile(
    [
      zipSync(
        Object.fromEntries(
          Object.entries(files).map(([path, value]) => [
            path,
            Uint8Array.from(strToU8(JSON.stringify(value))),
          ]),
        ),
      ) as Uint8Array<ArrayBuffer>,
    ],
    'slack.zip',
    { lastModified: 1700000000000 },
  ) as unknown as File;
}
const users = [
  { id: 'U1', team_id: 'T1', name: 'person' },
  { id: 'UBOT', is_bot: true },
];
const channels = [{ id: 'C1', name: 'general' }];
describe('browser Slack ZIP reader', () => {
  it('accepts a messages wrapper on day files and still filters bot activity', async () => {
    const person = { user: 'U1', ts: '1700000000.000001', text: 'hello' };
    const files = {
      'users.json': users,
      'channels.json': channels,
      'general/2026-01-01.json': { messages: [person, { ...person, user: 'UBOT' }] },
    };
    const parsed = await readSlackArchive(archive(files));
    expect((await collect(parsed)).find((b) => b.kind === 'messages')?.records).toEqual([person]);
    for (const invalid of [
      { 'users.json': { messages: users } },
      { 'channels.json': { messages: channels } },
      { 'general/2026-01-01.json': { messages: [null] } },
    ]) {
      await expect(readSlackArchive(archive({ ...files, ...invalid }))).rejects.toThrow(
        'invalid JSON',
      );
    }
  });

  it('previews wrapped exports and sends only public-channel files in stable bounded batches', async () => {
    const file = archive({
      'export/users.json': users,
      'export/channels.json': channels,
      'export/general/2026-01-01.json': Array.from({ length: 1001 }, (_, n) => ({
        user: 'U1',
        ts: `${1700000000 + n}.000001`,
        text: 'text',
      })),
      'export/DSECRET/2026-01-01.json': [{ text: 'PRIVATE' }],
      'export/private/2026-01-01.json': [{ text: 'PRIVATE' }],
    });
    const parsed = await readSlackArchive(file);
    expect(parsed).toMatchObject({ people: 1, channels: 1, teamId: 'T1' });
    const batches = await collect(parsed);
    expect(batches.map((b) => b.records.length)).toEqual([2, 1000, 1]);
    expect(parsed.batchCount).toBe(3);
    expect(batches.map((b) => b.usersComplete)).toEqual([true, undefined, undefined]);
    expect(JSON.stringify(batches)).not.toContain('PRIVATE');
    expect(await collect(parsed)).toEqual(batches);
    expect(await collect(await readSlackArchive(file))).toEqual(batches);
  });
  it("packs a channel's consecutive day files into one batch, never across channels", async () => {
    const day = (n: number, start: number) =>
      Array.from({ length: n }, (_, i) => ({ user: 'U1', ts: `${start + i}.000001`, text: 't' }));
    const file = archive({
      'users.json': users,
      'channels.json': [...channels, { id: 'C2', name: 'random' }],
      'general/2026-01-01.json': day(2, 1700000000),
      'general/2026-01-02.json': day(950, 1700100000),
      'general/2026-01-03.json': day(60, 1700200000),
      'random/2026-01-01.json': day(3, 1700300000),
    });
    const parsed = await readSlackArchive(file);
    const batches = await collect(parsed);
    expect(batches.map((b) => [b.kind, b.channel?.id, b.records.length])).toEqual([
      ['users', undefined, 2],
      ['messages', 'C1', 1000],
      ['messages', 'C1', 12],
      ['messages', 'C2', 3],
    ]);
    expect(parsed.batchCount).toBe(4);
    expect(new Set(batches.map((b) => b.batchId)).size).toBe(4);
    expect(await collect(await readSlackArchive(file))).toEqual(batches);
  });
  it('marks only the last users batch as completing the list', async () => {
    const many = Array.from({ length: 1001 }, (_, n) => ({ id: `U${n}`, team_id: 'T1' }));
    const batches = await collect(
      await readSlackArchive(archive({ 'users.json': many, 'channels.json': channels })),
    );
    expect(batches.map((b) => [b.records.length, b.usersComplete])).toEqual([
      [1000, undefined],
      [1, true],
    ]);
  });
  it.each(['users', 'messages'] as const)(
    'splits %s by UTF-8 bytes before reaching 1,000 records',
    async (kind) => {
      const records = Array.from({ length: 1000 }, (_, n) =>
        kind === 'users'
          ? { id: `U${n}`, name: '界'.repeat(300) }
          : { user: 'U1', ts: `${1700000000 + n}.000001`, text: '界'.repeat(300) },
      );
      const batches = (
        await collect(
          await readSlackArchive(
            archive({
              'users.json': kind === 'users' ? records : users,
              'channels.json': channels,
              ...(kind === 'messages' ? { 'general/2026-01-01.json': records } : {}),
            }),
          ),
        )
      ).filter((batch) => batch.kind === kind);
      expect(batches).toHaveLength(2);
      expect(batches.flatMap((batch) => batch.records)).toEqual(records);
      for (const batch of batches) {
        expect(batch.records.length).toBeLessThan(1000);
        const request = { ...batch, id: '00000000-0000-4000-8000-000000000001' };
        expect(new TextEncoder().encode(JSON.stringify(request)).length).toBeLessThan(768 * 1024);
      }
      if (kind === 'users')
        expect(batches.map((batch) => batch.usersComplete)).toEqual([undefined, true]);
    },
  );
  describe('in a worker', () => {
    class FakeWorker {
      static instances: FakeWorker[] = [];
      static reply: 'host' | 'crash' = 'host';
      received: ToArchiveWorker[] = [];
      terminated = false;
      onmessage: ((event: { data: FromArchiveWorker }) => void) | null = null;
      onerror: ((event: { preventDefault(): void }) => void) | null = null;
      onmessageerror: (() => void) | null = null;
      host = archiveWorkerHost((data) => this.onmessage?.({ data }));
      constructor() {
        FakeWorker.instances.push(this);
      }
      postMessage(message: ToArchiveWorker) {
        this.received.push(message);
        if (FakeWorker.reply === 'crash') this.onerror?.({ preventDefault() {} });
        else void this.host(message);
      }
      terminate() {
        this.terminated = true;
      }
    }
    const zip = () =>
      archive({
        'users.json': users,
        'channels.json': channels,
        'general/2026-01-01.json': [{ user: 'U1', ts: '1700000000.000001' }],
      });
    beforeEach(() => {
      FakeWorker.instances = [];
      FakeWorker.reply = 'host';
      vi.stubGlobal('Worker', FakeWorker);
    });
    afterEach(() => vi.unstubAllGlobals());

    it('parses there, one requested batch at a time, and stops the worker when done', async () => {
      const parsed = await readSlackArchive(zip());
      expect(parsed).toMatchObject({ people: 1, channels: 1, teamId: 'T1', batchCount: 2 });
      expect(parsed).not.toHaveProperty('observedAt');
      expect(FakeWorker.instances.map((w) => [w.received.length, w.terminated])).toEqual([
        [1, true],
      ]);
      const walk = parsed.batches();
      expect((await walk.next()).value).toMatchObject({ kind: 'users' });
      const uploading = FakeWorker.instances[1];
      expect(uploading?.received.map((m) => m.kind)).toEqual(['stream']);
      expect((await walk.next()).value).toMatchObject({ kind: 'messages' });
      expect(uploading?.received.map((m) => m.kind)).toEqual(['stream', 'next']);
      expect((await walk.next()).done).toBe(true);
      expect(uploading?.terminated).toBe(true);
    });
    it('gives the same batches as the main thread and stops the worker on an abandoned walk', async () => {
      const file = zip();
      const parsed = await readSlackArchive(file);
      const inWorker = await collect(parsed);
      vi.unstubAllGlobals();
      expect(await collect(await readSlackArchive(file))).toEqual(inWorker);
      vi.stubGlobal('Worker', FakeWorker);
      const walk = parsed.batches();
      await walk.next();
      await walk.return(undefined);
      expect(FakeWorker.instances.at(-1)?.terminated).toBe(true);
    });
    it('reports a parsing failure from the worker as the same message', async () => {
      await expect(
        readSlackArchive(archive({ 'users.json': {}, 'channels.json': channels })),
      ).rejects.toThrow('invalid JSON');
      expect(FakeWorker.instances[0]?.terminated).toBe(true);
    });
    it('reads here instead when the worker cannot run', async () => {
      FakeWorker.reply = 'crash';
      const parsed = await readSlackArchive(zip());
      expect(parsed.batchCount).toBe(2);
      expect((await collect(parsed)).map((b) => b.kind)).toEqual(['users', 'messages']);
    });
    it('does not silently restart when the worker dies after sending a batch', async () => {
      const walk = (await readSlackArchive(zip())).batches();
      await walk.next();
      FakeWorker.reply = 'crash';
      await expect(walk.next()).rejects.toThrow('partway through');
    });
  });
  it('holds no records after reading and parses day files only as the upload reaches them', async () => {
    const parsed = await readSlackArchive(
      archive({
        'users.json': users,
        'channels.json': channels,
        'general/2026-01-01.json': [{ user: 'U1', ts: '1700000000.000001', text: 'WORDS' }],
      }),
    );
    expect(Object.keys(parsed).sort()).toEqual([
      'batchCount',
      'batches',
      'channels',
      'people',
      'teamId',
    ]);
    const parse = vi.spyOn(JSON, 'parse');
    try {
      const walk = parsed.batches();
      expect((await walk.next()).value).toMatchObject({ kind: 'users' });
      expect(parse).toHaveBeenCalledTimes(2);
      expect((await walk.next()).value).toMatchObject({ kind: 'messages' });
      expect(parse).toHaveBeenCalledTimes(3);
      expect((await walk.next()).done).toBe(true);
    } finally {
      parse.mockRestore();
    }
  });
  it('refuses a bad day file when it is chosen, not partway through the upload', async () => {
    await expect(
      readSlackArchive(
        archive({
          'users.json': users,
          'channels.json': channels,
          'general/2026-01-01.json': { messages: null },
        }),
      ),
    ).rejects.toThrow('invalid JSON');
  });
  it('reads an empty day, wrapped or not, as a day with no messages', async () => {
    const person = { user: 'U1', ts: '1700000000.000001', text: 'hello' };
    const parsed = await readSlackArchive(
      archive({
        'users.json': users,
        'channels.json': channels,
        'general/2026-01-01.json': { messages: [] },
        'general/2026-01-02.json': [],
        'general/2026-01-03.json': [person],
      }),
    );
    const messages = (await collect(parsed)).filter((batch) => batch.kind === 'messages');
    expect(messages.flatMap((batch) => batch.records)).toEqual([person]);
  });
  it('leaves bot joins, messages and reactions out of the batches it sends', async () => {
    const parsed = await readSlackArchive(
      archive({
        'users.json': users,
        'channels.json': channels,
        'general/2026-01-01.json': [
          { type: 'message', subtype: 'channel_join', user: 'UBOT', ts: '1700000000.000001' },
          { type: 'message', user: 'UBOT', ts: '1700000001.000001' },
          {
            type: 'message',
            user: 'U1',
            ts: '1700000002.000001',
            reactions: [
              { name: 'wave', users: ['UBOT', 'U1'], count: 2 },
              { name: 'robot_face', users: ['UBOT'], count: 1 },
            ],
          },
        ],
      }),
    );
    const messages = (await collect(parsed)).filter((batch) => batch.kind === 'messages');
    expect(messages.flatMap((batch) => batch.records)).toEqual([
      {
        type: 'message',
        user: 'U1',
        ts: '1700000002.000001',
        reactions: [{ name: 'wave', users: ['U1'], count: 2 }],
      },
    ]);
  });
  it('keeps app posts by known people and only the human reactions on bot posts', async () => {
    const app = { user: 'U1', bot_id: 'B1', text: 'A note', ts: '1700000001.000001' };
    const unknown = { ...app, user: 'U2', ts: '1700000002.000001' };
    const parsed = await readSlackArchive(
      archive({
        'users.json': [
          { id: 'U1', is_bot: false },
          { id: 'UBOT', is_bot: true },
        ],
        'channels.json': channels,
        'general/2026-01-01.json': [
          app,
          unknown,
          {
            type: 'message',
            user: 'UBOT',
            text: 'Bot post',
            ts: '1700000003.000001',
            reactions: [{ name: 'wave', users: ['U1', 'UBOT'], count: 2 }],
          },
        ],
      }),
    );
    expect((await collect(parsed)).find((b) => b.kind === 'messages')?.records).toEqual([
      { user: 'U1', text: 'A note', ts: app.ts },
      unknown,
      { type: 'message', ts: '1700000003.000001', reactions: [{ name: 'wave', users: ['U1'] }] },
    ]);
  });

  it('keeps a person who authorised the app, and a bot that did is still a bot', async () => {
    const parsed = await readSlackArchive(
      archive({
        'users.json': [
          { id: 'UAPP', is_bot: false, is_app_user: true },
          { id: 'UBOT', is_bot: true, is_app_user: true },
        ],
        'channels.json': channels,
        'general/2026-01-01.json': [
          { user: 'UAPP', ts: '1700000000.000001' },
          { user: 'UBOT', ts: '1700000001.000001' },
        ],
      }),
    );
    expect(parsed).toMatchObject({ people: 1 });
    const messages = (await collect(parsed)).filter((batch) => batch.kind === 'messages');
    expect(messages.flatMap((batch) => batch.records).map((row) => row.user)).toEqual(['UAPP']);
  });
  it('completes an empty users list, so the message batches after it are accepted', async () => {
    const message = { user: 'U1', ts: '1700000000.000001', text: 'text' };
    const parsed = await readSlackArchive(
      archive({
        'users.json': [],
        'channels.json': channels,
        'general/2026-01-01.json': [message],
      }),
    );
    expect(parsed).toMatchObject({ people: 0, channels: 1, batchCount: 2 });
    const batches = await collect(parsed);
    expect(batches.map((b) => [b.kind, b.records.length, b.usersComplete])).toEqual([
      ['users', 0, true],
      ['messages', 1, undefined],
    ]);
    // Only the users file does this: an emptied day file is not worth a batch.
    const botsOnly = await readSlackArchive(
      archive({
        'users.json': users,
        'channels.json': channels,
        'general/2026-01-01.json': [{ user: 'UBOT', ts: '1700000000.000001' }],
      }),
    );
    expect((await collect(botsOnly)).map((b) => b.kind)).toEqual(['users']);
  });

  it('still refuses an export with nobody and nothing in it', async () => {
    await expect(
      readSlackArchive(archive({ 'users.json': [], 'channels.json': channels })),
    ).rejects.toThrow('no people or public-channel activity');
  });

  it('leaves an ambiguous workspace unpinned', async () => {
    const parsed = await readSlackArchive(
      archive({ 'users.json': [...users, { id: 'U2', team_id: 'T2' }], 'channels.json': channels }),
    );
    expect(parsed.teamId).toBeUndefined();
  });
  it('rejects malformed or ambiguous exports and unsafe names', async () => {
    await expect(
      readSlackArchive(archive({ 'users.json': {}, 'channels.json': channels })),
    ).rejects.toThrow('invalid JSON');
    await expect(readSlackArchive(archive({ 'users.json': users }))).rejects.toThrow(
      'users.json and channels.json',
    );
    await expect(
      readSlackArchive(archive({ '../users.json': users, '../channels.json': channels })),
    ).rejects.toThrow('filename');
    await expect(
      readSlackArchive(
        archive({
          'a/users.json': users,
          'a/channels.json': channels,
          'b/users.json': users,
          'b/channels.json': channels,
        }),
      ),
    ).rejects.toThrow('users.json and channels.json');
  });
  it('names the file cap and the terminal import when a ZIP has too many files', async () => {
    const files = Object.fromEntries(
      Array.from({ length: 20_001 }, (_, n) => [`f/${n}.txt`, Uint8Array.of()]),
    );
    const zip = zipSync({
      ...files,
      'users.json': strToU8('[]'),
      'channels.json': strToU8('[]'),
    });
    await expect(
      readSlackArchive(
        new NodeFile([zip as Uint8Array<ArrayBuffer>], 'many.zip') as unknown as File,
      ),
    ).rejects.toThrow(/20,000 files\. Use the terminal import/);
  }, 60_000);
  it('rejects oversized ZIP entries before decompressing them', async () => {
    const file = archive({ 'users.json': users, 'channels.json': channels });
    const bytes = new Uint8Array(await file.arrayBuffer());
    new DataView(bytes.buffer).setUint32(22, 65 * 1024 * 1024, true);
    const oversized = new NodeFile([bytes], 'oversized.zip') as unknown as File;
    await expect(readSlackArchive(oversized)).rejects.toThrow('64 MB');
  });
});
