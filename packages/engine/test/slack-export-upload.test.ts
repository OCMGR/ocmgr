import { createHash, randomUUID } from 'node:crypto';
import {
  createSlackExportConnector,
  parseMessages,
  type SlackMessage,
} from '@ocmgr/connector-slack';
import { activityMetadata, type Connector, WebhookResult } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { runBackfill } from '../src/backfill.js';
import { validateBackfill } from '../src/backfill-jobs.js';
import { assertSourceFileToRead } from '../src/connections.js';
import {
  getInbound,
  InboundPayloadError,
  listInbound,
  processInbound,
  recordInbound,
  replayInbound,
} from '../src/inbound.js';
import { redactMember } from '../src/redact.js';
import { setupStatus } from '../src/setup.js';
import { importSlackExportBatch } from '../src/slack-export-upload.js';

describe.skipIf(databaseUrl() === null)('Slack browser export intake', () => {
  let t: TestDatabase;
  let workspace: string;
  let id: string;
  const run = <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) =>
    t.db.tenant(workspace, fn);
  const base = () => ({
    id,
    batchId: randomUUID().replaceAll('-', '').repeat(2),
    observedAt: '2026-01-01T00:00:00.000Z',
  });
  beforeAll(async () => {
    t = await freshDatabase();
    workspace = await seedWorkspace(t.system);
    id = await run(async (tx) => {
      const id = await seedConnection(tx, 'slack');
      await tx
        .update(schema.connections)
        .set({ config: { connector: 'slack-export', browserUpload: true, teamId: 'TTEST' } })
        .where(eq(schema.connections.id, id));
      return id;
    });
    await run((tx) =>
      importSlackExportBatch(
        tx,
        {
          ...base(),
          kind: 'users',
          usersComplete: true,
          records: [{ id: 'USEEDBOT', is_bot: true }],
        },
        { type: 'user' },
      ),
    );
  });
  afterAll(async () => {
    await t?.close();
  });
  it('takes up to 1,000 records in one batch, and processes them as one page', async () => {
    const records = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        type: 'message',
        user: `UBATCH${i % 40}`,
        ts: `1710000000.${String(i).padStart(6, '0')}`,
        text: 'not stored',
      }));
    // Its own connection: the other cases list this suite's shared receipts.
    const connection = await run(async (tx) => {
      const connection = await seedConnection(tx, 'slack');
      await tx
        .update(schema.connections)
        .set({ config: { connector: 'slack-export', browserUpload: true, teamId: 'TTEST' } })
        .where(eq(schema.connections.id, connection));
      return connection;
    });
    await run((tx) =>
      importSlackExportBatch(
        tx,
        { ...base(), id: connection, kind: 'users', usersComplete: true, records: [] },
        { type: 'user' },
      ),
    );
    const messages = {
      ...base(),
      id: connection,
      kind: 'messages' as const,
      channel: { id: 'CBATCH', name: 'batch' },
    };
    await expect(
      run((tx) =>
        importSlackExportBatch(tx, { ...messages, records: records(1001) }, { type: 'user' }),
      ),
    ).rejects.toThrow();
    const accepted = await run((tx) =>
      importSlackExportBatch(tx, { ...messages, records: records(1000) }, { type: 'user' }),
    );
    const processed = await processInbound(t.db, workspace, accepted.inbound_event_id);
    expect(processed?.activityIds).toHaveLength(1000);
  });

  it('accepts an empty final users batch as the end of the list, and no other empty batch', async () => {
    const connection = await run(async (tx) => {
      const connection = await seedConnection(tx, 'slack');
      await tx
        .update(schema.connections)
        .set({ config: { connector: 'slack-export', browserUpload: true } })
        .where(eq(schema.connections.id, connection));
      return connection;
    });
    const importBatch = (input: Parameters<typeof importSlackExportBatch>[1]) =>
      run((tx) => importSlackExportBatch(tx, input, { type: 'user' }));
    const messages = {
      ...base(),
      id: connection,
      kind: 'messages' as const,
      channel: { id: 'CTEST', name: 'general' },
    };
    const message = { type: 'message', user: 'UHUMAN', ts: '1700000000.000001' };
    await expect(importBatch({ ...messages, records: [message] })).rejects.toThrow(/users batch/);
    await expect(
      importBatch({ ...base(), id: connection, kind: 'users', records: [] }),
    ).rejects.toThrow(/no records/);
    await expect(importBatch({ ...messages, records: [] })).rejects.toThrow(/no records/);

    const empty = await importBatch({
      ...base(),
      id: connection,
      kind: 'users',
      usersComplete: true,
      records: [],
    });
    expect(empty.duplicate).toBe(false);
    // The receipt is an ordinary one, with nothing to ingest.
    const processed = await processInbound(t.db, workspace, empty.inbound_event_id);
    expect(processed).toMatchObject({ activityIds: [], identityIds: [] });

    const accepted = await importBatch({ ...messages, records: [message] });
    expect(accepted.duplicate).toBe(false);
  });

  it('queues metadata only, preserves threads/reactions, and imports once as history', async () => {
    const input = {
      ...base(),
      kind: 'messages' as const,
      channel: { id: 'CTEST', name: 'general' },
      records: [
        {
          type: 'message',
          user: 'UTEST',
          ts: '1700000000.000001',
          text: 'SECRET ROOT',
          reactions: [{ name: 'heart', users: ['UOTHER'], count: 1 }],
        },
        {
          type: 'message',
          user: 'UOTHER',
          ts: '1700000001.000001',
          thread_ts: '1700000000.000001',
          text: 'SECRET REPLY',
        },
      ],
    };
    const receipt = await run((tx) => importSlackExportBatch(tx, input, { type: 'user' }));
    expect(await run((tx) => importSlackExportBatch(tx, input, { type: 'user' }))).toEqual({
      ...receipt,
      duplicate: true,
    });
    // A retry that spells the connection's UUID in upper case is the same batch.
    expect(
      await run((tx) =>
        importSlackExportBatch(tx, { ...input, id: input.id.toUpperCase() }, { type: 'user' }),
      ),
    ).toEqual({ ...receipt, duplicate: true });
    const stored = await run((tx) => getInbound(tx, receipt.inbound_event_id));
    expect(JSON.stringify(stored)).not.toContain('SECRET');
    const result = await processInbound(t.db, workspace, receipt.inbound_event_id);
    expect(result).not.toBeNull();
    const rows = await run((tx) =>
      tx.select().from(schema.activityEvents).where(eq(schema.activityEvents.connectionId, id)),
    );
    expect(rows).toHaveLength(3);
    expect(rows.filter((r) => r.type === 'message').map((r) => r.threadRef)).toEqual([
      'slack:CTEST:1700000000.000001',
      'slack:CTEST:1700000000.000001',
    ]);
    expect(JSON.stringify(rows)).not.toContain('SECRET');
    const runs = await run((tx) =>
      tx.select().from(schema.ingestRuns).where(eq(schema.ingestRuns.connectionId, id)),
    );
    expect(runs[0]?.kind).toBe('import');
    await processInbound(t.db, workspace, receipt.inbound_event_id);
    expect(
      await run((tx) =>
        tx.select().from(schema.activityEvents).where(eq(schema.activityEvents.connectionId, id)),
      ),
    ).toHaveLength(3);
    // Overlapping archive / different batch identity must still deduplicate natural keys.
    const again = await run((tx) =>
      importSlackExportBatch(tx, { ...input, batchId: base().batchId }, { type: 'user' }),
    );
    await processInbound(t.db, workspace, again.inbound_event_id);
    expect(
      await run((tx) =>
        tx.select().from(schema.activityEvents).where(eq(schema.activityEvents.connectionId, id)),
      ),
    ).toHaveLength(3);
  });
  describe('bots named only by a message batch', () => {
    const fresh = () =>
      run(async (tx) => {
        const connection = await seedConnection(tx, 'slack');
        await tx
          .update(schema.connections)
          .set({ config: { connector: 'slack-export', browserUpload: true } })
          .where(eq(schema.connections.id, connection));
        return connection;
      });
    const importBatch = (input: Parameters<typeof importSlackExportBatch>[1]) =>
      run((tx) => importSlackExportBatch(tx, input, { type: 'user' }));
    const users = (connection: string, records: Record<string, unknown>[]) =>
      importBatch({ ...base(), id: connection, kind: 'users', usersComplete: true, records });
    const messages = (connection: string) => ({
      ...base(),
      id: connection,
      kind: 'messages' as const,
      channel: { id: 'CTEST', name: 'general' },
      records: [
        { type: 'message', subtype: 'channel_join', user: 'UROBOT', ts: '1700000000.000001' },
        { type: 'message', subtype: 'channel_join', user: 'UAPP', ts: '1700000001.000001' },
        {
          type: 'message',
          user: 'UHUMAN',
          ts: '1700000002.000001',
          reactions: [{ name: 'wave', users: ['UROBOT', 'UHUMAN', 'UAPP'] }],
        },
      ],
    });
    const accounts = async (connection: string) =>
      (
        await run((tx) =>
          tx
            .select({ externalId: schema.identities.externalId })
            .from(schema.identities)
            .where(eq(schema.identities.connectionId, connection)),
        )
      ).map((identity) => identity.externalId);

    it('creates no identity for a bot from a users batch, then a messages batch with a bot reactor', async () => {
      const connection = await fresh();
      await users(connection, [
        { id: 'UHUMAN', name: 'person' },
        { id: 'UROBOT', name: 'robot', is_bot: true },
        { id: 'UAPP', name: 'app', is_app_user: true },
      ]);
      const receipt = await importBatch(messages(connection));
      const [stored] = await run((tx) =>
        tx
          .select({ payload: schema.inboundEvents.payload })
          .from(schema.inboundEvents)
          .where(eq(schema.inboundEvents.id, receipt.inbound_event_id)),
      );
      expect(JSON.stringify(stored?.payload)).not.toMatch(/UROBOT/);
      await processInbound(t.db, workspace, receipt.inbound_event_id);
      expect((await accounts(connection)).sort()).toEqual(['UAPP', 'UHUMAN']);
    });
    it('refuses a messages batch before any users batch, then takes the same batch after one', async () => {
      const connection = await fresh();
      const batch = messages(connection);
      await expect(importBatch(batch)).rejects.toMatchObject({
        code: 'USAGE',
        hint: 'SLACK_EXPORT_USERS_FIRST',
      });
      await expect(accounts(connection)).resolves.toEqual([]);
      await users(connection, [{ id: 'UROBOT', is_bot: true }]);
      const receipt = await importBatch(batch);
      await processInbound(t.db, workspace, receipt.inbound_event_id);
      const imported = await accounts(connection);
      expect(imported).toContain('UHUMAN');
      expect(imported).not.toContain('UROBOT');
    });
    it('holds messages until the last users batch, which is the one naming the bot', async () => {
      const connection = await fresh();
      const part = (records: Record<string, unknown>[], last: boolean) =>
        importBatch({
          ...base(),
          id: connection,
          kind: 'users',
          ...(last ? { usersComplete: true as const } : {}),
          records,
        });
      await part([{ id: 'UHUMAN', name: 'person' }], false);
      const batch = messages(connection);
      await expect(importBatch(batch)).rejects.toMatchObject({ hint: 'SLACK_EXPORT_USERS_FIRST' });
      await part([{ id: 'UROBOT', is_bot: true }], true);
      const receipt = await importBatch(batch);
      await processInbound(t.db, workspace, receipt.inbound_event_id);
      expect(await accounts(connection)).not.toContain('UROBOT');
      // A second export closes the gate until its own list is finished.
      await part([{ id: 'UNEWBOT', is_bot: true }], false);
      await expect(importBatch(messages(connection))).rejects.toMatchObject({
        hint: 'SLACK_EXPORT_USERS_FIRST',
      });
    });
    it('keeps what a users batch said when the same batch is retried as a duplicate', async () => {
      const connection = await fresh();
      const batch = {
        ...base(),
        id: connection,
        kind: 'users' as const,
        usersComplete: true as const,
        records: [{ id: 'UROBOT', is_bot: true }],
      };
      await importBatch(batch);
      expect((await importBatch(batch)).duplicate).toBe(true);
      const receipt = await importBatch(messages(connection));
      await processInbound(t.db, workspace, receipt.inbound_event_id);
      expect(await accounts(connection)).not.toContain('UROBOT');
    });
    it('does not reopen or close the users gate on delayed retries', async () => {
      const id = await fresh();
      const partial = { ...base(), id, kind: 'users' as const, records: [{ id: 'UHUMAN' }] };
      const final = { ...partial, usersComplete: true as const };
      const first = await importBatch(partial);
      const last = await importBatch(final);
      expect(last.duplicate).toBe(false);
      expect(await importBatch(partial)).toEqual({ ...first, duplicate: true });
      const page = messages(id);
      const accepted = await importBatch(page);
      await importBatch({ ...partial, batchId: base().batchId });
      expect(await importBatch(final)).toEqual({ ...last, duplicate: true });
      await expect(importBatch(messages(id))).rejects.toMatchObject({
        hint: 'SLACK_EXPORT_USERS_FIRST',
      });
      // The new upload must wait, but an already accepted page still has a receipt.
      expect(await importBatch(page)).toEqual({ ...accepted, duplicate: true });
    });

    it('matches the submitted message batch across roster changes and accepts corrections', async () => {
      const id = await fresh();
      await users(id, [{ id: 'UROBOT', is_bot: true }]);
      const page = messages(id);
      const first = await importBatch(page);
      await processInbound(t.db, workspace, first.inbound_event_id);
      await users(id, [{ id: 'UROBOT', is_bot: false }]);
      const retry = await importBatch({
        ...page,
        observedAt: '2026-01-02T00:00:00.000Z',
        records: page.records.map((r) => Object.fromEntries(Object.entries(r).reverse())),
      });
      expect(retry).toEqual({ ...first, duplicate: true });
      expect(await accounts(id)).not.toContain('UROBOT');
      const corrected = await importBatch({ ...page, records: page.records.slice(0, 1) });
      expect(corrected.duplicate).toBe(false);
      await processInbound(t.db, workspace, corrected.inbound_event_id);
      expect(await accounts(id)).toContain('UROBOT');
    });

    it('keeps a known bot excluded across repeated rows and profiles with no bot flag', async () => {
      const id = await fresh();
      const bot = { id: 'UROBOT', is_bot: true };
      await users(id, [bot, bot]);
      const sparse = await users(id, [
        { id: 'UROBOT', name: 'robot', is_app_user: true },
        { id: 'UFIRST', name: 'first' },
      ]);
      await processInbound(t.db, workspace, sparse.inbound_event_id);
      const page = await importBatch(messages(id));
      await processInbound(t.db, workspace, page.inbound_event_id);
      expect((await accounts(id)).sort()).toEqual(['UAPP', 'UFIRST', 'UHUMAN']);
    });

    it('returns an older receipt for the same page, and imports the archive again once it holds more', async () => {
      const id = await fresh();
      await users(id, [{ id: 'UHUMAN', is_bot: false }]);
      const page = messages(id);
      // What receipts were keyed on before `deliveryId`: the parsed page.
      const parsed = parseMessages(
        { connectionId: id, ingestRunId: 'upload', now: () => page.observedAt },
        page.channel.id,
        page.records as unknown as SlackMessage[],
        {
          networkPublic: true,
          storeMessageText: false,
          ref: '#general',
          previousChannel: 'general',
          excludedUsers: new Set(),
        },
      );
      const raw = Buffer.from(
        JSON.stringify(
          WebhookResult.parse({
            fragments: parsed.fragments,
            activities: parsed.activities.map(({ body: _body, ...event }) => ({
              ...event,
              payload: activityMetadata(event.payload),
            })),
          }),
        ),
      );
      const prior = await run((tx) =>
        recordInbound(tx, {
          connectionId: id,
          providerEventId: `slack-export:${page.batchId}:${createHash('sha256').update(raw).digest('hex')}`,
          adapter: 'slack-export',
          verified: true,
          raw,
        }),
      );
      expect(await importBatch(page)).toEqual({ ...prior, duplicate: true });
      // A newer uploader keeps the archive's batch ids and sends reactions to bot posts too.
      const again = await importBatch({
        ...page,
        records: [
          ...page.records,
          {
            type: 'message',
            subtype: 'bot_message',
            ts: '1700000003.000001',
            reactions: [{ name: 'tada', users: ['UREACTED'] }],
          },
        ],
      });
      expect(again.duplicate).toBe(false);
      await processInbound(t.db, workspace, again.inbound_event_id);
      expect(await accounts(id)).toContain('UREACTED');
    });

    it('reads a user list again once the connection names its Slack workspace', async () => {
      const id = await fresh();
      const list = {
        ...base(),
        id,
        kind: 'users' as const,
        usersComplete: true as const,
        records: [
          { id: 'UGUEST', team_id: 'T2', is_bot: false, profile: { email: 'guest@example.test' } },
        ],
      };
      const verified = async (receipt: { inbound_event_id: string }) => {
        const [row] = await run((tx) =>
          tx
            .select({ payload: schema.inboundEvents.payload })
            .from(schema.inboundEvents)
            .where(eq(schema.inboundEvents.id, receipt.inbound_event_id)),
        );
        return JSON.stringify(row?.payload).includes('"verified":true');
      };
      // Unnamed, everybody's address counts as confirmed; named, another workspace's does not.
      const first = await importBatch(list);
      expect(await importBatch(list)).toEqual({ ...first, duplicate: true });
      await run((tx) =>
        tx
          .update(schema.connections)
          .set({ config: { connector: 'slack-export', browserUpload: true, teamId: 'T1' } })
          .where(eq(schema.connections.id, id)),
      );
      const second = await importBatch(list);
      expect(second.duplicate).toBe(false);
      expect([await verified(first), await verified(second)]).toEqual([true, false]);
    });
    it('believes a later users batch that lists a former bot as a person', async () => {
      const connection = await fresh();
      await users(connection, [{ id: 'UROBOT', is_bot: true }]);
      await users(connection, [{ id: 'UROBOT', name: 'now a person', is_bot: false }]);
      const receipt = await importBatch(messages(connection));
      await processInbound(t.db, workspace, receipt.inbound_event_id);
      expect(await accounts(connection)).toContain('UROBOT');
    });
  });
  it('refuses a run on an upload-only connection without touching its health', async () => {
    const connection = await run(async (tx) => {
      const created = await seedConnection(tx, 'slack');
      await tx
        .update(schema.connections)
        .set({ config: { connector: 'slack-export', browserUpload: true } })
        .where(eq(schema.connections.id, created));
      return created;
    });
    const refusal = { code: 'USAGE', name: 'RequestRefusedError' };
    await expect(
      validateBackfill(run, { id: connection }, () => createSlackExportConnector() as never),
    ).rejects.toMatchObject(refusal);
    await expect(
      runBackfill(t.db, workspace, connection, createSlackExportConnector() as never, {}),
    ).rejects.toMatchObject(refusal);
    const [row] = await run((tx) =>
      tx
        .select({ status: schema.connections.status })
        .from(schema.connections)
        .where(eq(schema.connections.id, connection)),
    );
    expect(row?.status).toBe('active');
    const runs = await run((tx) =>
      tx.select().from(schema.ingestRuns).where(eq(schema.ingestRuns.connectionId, connection)),
    );
    expect(runs).toEqual([]);
  });
  it('still runs a legacy file connection that also takes browser uploads', async () => {
    expect(() =>
      assertSourceFileToRead({
        connector: 'slack-export',
        browserUpload: true,
        path: '/data/imports/slack.zip',
      }),
    ).not.toThrow();
  });
  it('imports human profiles but excludes bots', async () => {
    const receipt = await run((tx) =>
      importSlackExportBatch(
        tx,
        {
          ...base(),
          kind: 'users',
          records: [
            {
              id: 'UPROFILE',
              team_id: 'TTEST',
              name: 'person',
              profile: { real_name: 'Example Person', email: 'person@example.test' },
            },
            { id: 'UBOT', is_bot: true, name: 'bot' },
          ],
        },
        { type: 'user' },
      ),
    );
    await processInbound(t.db, workspace, receipt.inbound_event_id);
    const identities = await run((tx) =>
      tx.select().from(schema.identities).where(eq(schema.identities.connectionId, id)),
    );
    expect(identities.some((i) => i.externalId === 'UPROFILE')).toBe(true);
    expect(identities.some((i) => i.externalId === 'UBOT')).toBe(false);
  });
  it.each([
    ['a lone surrogate', 'USURROGATE', 'Lone\ud83d', 'Lone\ufffd'],
    ['NUL', 'UNUL', `N${String.fromCharCode(0)}UL`, 'NUL'],
  ])(
    'imports a profile whose name holds %s instead of accepting a batch it cannot process',
    async (_, accountId, realName, stored) => {
      const receipt = await run((tx) =>
        importSlackExportBatch(
          tx,
          {
            ...base(),
            kind: 'users',
            records: [{ id: accountId, name: 'person', profile: { real_name: realName } }],
          },
          { type: 'user' },
        ),
      );
      const [row] = await run((tx) =>
        tx
          .select()
          .from(schema.inboundEvents)
          .where(eq(schema.inboundEvents.id, receipt.inbound_event_id)),
      );
      expect(row?.payload).not.toBeNull();
      expect(row?.rawPayload).toBeNull();
      expect(await processInbound(t.db, workspace, receipt.inbound_event_id)).not.toBeNull();
      const [processed] = await run((tx) =>
        tx
          .select({ status: schema.inboundEvents.status })
          .from(schema.inboundEvents)
          .where(eq(schema.inboundEvents.id, receipt.inbound_event_id)),
      );
      expect(processed?.status).toBe('processed');
      const identities = await run((tx) =>
        tx.select().from(schema.identities).where(eq(schema.identities.externalId, accountId)),
      );
      expect(identities).toHaveLength(1);
      const observations = await run((tx) =>
        tx
          .select({ value: schema.observations.value })
          .from(schema.observations)
          .where(eq(schema.observations.identityId, identities[0]?.id as string)),
      );
      expect(observations.map((o) => o.value)).toContain(stored);
    },
  );
  it('erases queued profile batches for a known person before processing', async () => {
    const [identity] = await run((tx) =>
      tx.select().from(schema.identities).where(eq(schema.identities.externalId, 'UPROFILE')),
    );
    expect(identity?.memberId).toBeTruthy();
    const receipt = await run((tx) =>
      importSlackExportBatch(
        tx,
        { ...base(), kind: 'users', records: [{ id: 'UPROFILE', name: 'queued-private-name' }] },
        { type: 'user' },
      ),
    );
    await redactMember(t.db, workspace, {
      memberId: identity?.memberId as string,
      reason: 'Test queued import erasure',
    });
    const [stored] = await run((tx) =>
      tx
        .select()
        .from(schema.inboundEvents)
        .where(eq(schema.inboundEvents.id, receipt.inbound_event_id)),
    );
    expect(stored?.payload).toBeNull();
    expect(stored?.redactedAt).not.toBeNull();
    expect(await processInbound(t.db, workspace, receipt.inbound_event_id)).toBeNull();
  });
  it('marks parsed-size refusals as splittable without retaining a receipt', async () => {
    await run((tx) =>
      importSlackExportBatch(
        tx,
        {
          ...base(),
          kind: 'users',
          usersComplete: true,
          records: [{ id: 'USEEDBOT', is_bot: true }],
        },
        { type: 'user' },
      ),
    );
    const input = {
      ...base(),
      kind: 'messages' as const,
      channel: { id: `C${'A'.repeat(63)}`, name: 'n'.repeat(100) },
      records: Array.from({ length: 100 }, (_, index) => ({
        user: 'U1',
        ts: `1700000${String(index).padStart(3, '0')}.000001`,
        reactions: [{ name: 'r'.repeat(128), users: Array(20).fill(`U${'A'.repeat(63)}`) }],
      })),
    };
    expect(Buffer.byteLength(JSON.stringify(input))).toBeLessThan(768 * 1024);
    await expect(
      run((tx) => importSlackExportBatch(tx, input, { type: 'user' })),
    ).rejects.toMatchObject({ code: 'USAGE', hint: 'SLACK_EXPORT_BATCH_TOO_LARGE' });
  });
  it('preserves includeDeleted=false when a legacy connection switches to uploads', async () => {
    const filteredId = await run(async (tx) => {
      const id = await seedConnection(tx, 'slack');
      await tx
        .update(schema.connections)
        .set({
          config: { connector: 'slack-export', browserUpload: true, includeDeleted: false },
        })
        .where(eq(schema.connections.id, id));
      return id;
    });
    const receipt = await run((tx) =>
      importSlackExportBatch(
        tx,
        {
          ...base(),
          id: filteredId,
          kind: 'users',
          records: [
            { id: 'UACTIVE', name: 'Active Person' },
            { id: 'UDELETED', deleted: true, name: 'Excluded Person' },
          ],
        },
        { type: 'user' },
      ),
    );
    await processInbound(t.db, workspace, receipt.inbound_event_id);
    const identities = await run((tx) =>
      tx.select().from(schema.identities).where(eq(schema.identities.connectionId, filteredId)),
    );
    expect(identities.map((identity) => identity.externalId)).toEqual(['UACTIVE']);
  });
  it('refuses a wrong tenant, legacy connection, invalid channel and oversized records', async () => {
    const other = await seedWorkspace(t.system);
    const input = { ...base(), kind: 'users' as const, records: [{ id: 'U1' }] };
    await expect(
      t.db.tenant(other, (tx) => importSlackExportBatch(tx, input, { type: 'user' })),
    ).rejects.toThrow();
    const legacy = await run((tx) => seedConnection(tx, 'slack'));
    await expect(
      run((tx) => importSlackExportBatch(tx, { ...input, id: legacy }, { type: 'user' })),
    ).rejects.toThrow('browser uploads');
    await expect(
      run((tx) => importSlackExportBatch(tx, { ...input, kind: 'messages' }, { type: 'user' })),
    ).rejects.toThrow('channel');
    await expect(
      run((tx) =>
        importSlackExportBatch(
          tx,
          { ...input, records: [{ text: 'x'.repeat(800 * 1024) }] },
          { type: 'user' },
        ),
      ),
    ).rejects.toThrow('768 KiB');
  });

  describe('a batch stored without a payload', () => {
    const connector = createSlackExportConnector() as unknown as Connector;
    const bad = Buffer.from(
      JSON.stringify({
        fragments: [
          {
            source: 'slack',
            connectionId: 'x',
            externalId: 'USECRET',
            field: 'name',
            value: 'Secret Name \ud83d',
            verified: false,
            observedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
        activities: [],
      }),
    );
    const fixture = async () => {
      const connection = await run(async (tx) => {
        const connection = await seedConnection(tx, 'slack');
        await tx
          .update(schema.connections)
          .set({ config: { connector: 'slack-export', browserUpload: true, teamId: 'TTEST' } })
          .where(eq(schema.connections.id, connection));
        return connection;
      });
      const unstorable = async (batch = randomUUID().replaceAll('-', '').repeat(2)) => {
        const receipt = await run((tx) =>
          recordInbound(tx, {
            connectionId: connection,
            providerEventId: `slack-export:${batch}:${randomUUID().replaceAll('-', '').repeat(2)}`,
            raw: bad,
            verified: true,
            adapter: 'slack-export',
          }),
        );
        await processInbound(t.db, workspace, receipt.inbound_event_id).catch(() => null);
        return { batch, id: receipt.inbound_event_id };
      };
      const warnings = async () => {
        const status = await run((tx) =>
          setupStatus(tx, {
            connectorFor: () => connector,
            credentialsFor: (_connector, stored) => stored,
            publicUrl: 'https://ocmgr.test',
          }),
        );
        return status.connections.find((row) => row.id === connection)?.warnings ?? [];
      };
      return { connection, unstorable, warnings };
    };

    it('says how many failed and that uploading the ZIP again is the fix', async () => {
      const f = await fixture();
      expect(await f.warnings()).toEqual([]);
      const { batch } = await f.unstorable();
      await f.unstorable();
      // A replay of the same batch that failed too is still that one batch.
      await f.unstorable(batch);
      const said = await f.warnings();
      expect(said).toEqual([
        expect.stringMatching(/2 Slack export batches.*upload the ZIP again/i),
      ]);
      expect(said.join(' ')).not.toMatch(/USECRET|Secret Name|replay the delivery/i);
    });

    it('keeps it to the affected connection, and leaves replayable failures out', async () => {
      const f = await fixture();
      const other = await fixture();
      await f.unstorable();
      expect(await other.warnings()).toEqual([]);
      const readable = await run((tx) =>
        recordInbound(tx, {
          connectionId: other.connection,
          providerEventId: `slack-export:${'b'.repeat(64)}:${randomUUID()}`,
          raw: Buffer.from(JSON.stringify({ fragments: 'not a page', activities: [] })),
          verified: true,
          adapter: 'slack-export',
        }),
      );
      await processInbound(t.db, workspace, readable.inbound_event_id).catch(() => null);
      expect((await run((tx) => getInbound(tx, readable.inbound_event_id))).status).toBe('failed');
      expect(await other.warnings()).toEqual([]);
      // Its payload is there, so the replay is still offered and still accepted.
      const again = await run((tx) => replayInbound(tx, readable.inbound_event_id));
      expect(again.duplicate).toBe(false);
    });

    it('clears once the same batch has been uploaded again and imported', async () => {
      const f = await fixture();
      const { batch } = await f.unstorable();
      expect(await f.warnings()).toHaveLength(1);
      const repaired = await run((tx) =>
        recordInbound(tx, {
          connectionId: f.connection,
          providerEventId: `slack-export:${batch}:${randomUUID()}`,
          raw: Buffer.from(JSON.stringify({ fragments: [], activities: [] })),
          verified: true,
          adapter: 'slack-export',
        }),
      );
      // Accepted is not imported: it counts only once it is processed.
      expect(await f.warnings()).toHaveLength(1);
      await processInbound(t.db, workspace, repaired.inbound_event_id);
      expect(await f.warnings()).toEqual([]);
    });

    it('refuses a replay with what to do instead, and writes nothing', async () => {
      const f = await fixture();
      const { id: failed } = await f.unstorable();
      const replay = run((tx) => replayInbound(tx, failed));
      await expect(replay).rejects.toBeInstanceOf(InboundPayloadError);
      await expect(replay).rejects.toThrow(/upload the ZIP again/i);
      const rows = await run((tx) =>
        tx.select().from(schema.inboundEvents).where(eq(schema.inboundEvents.replayedFrom, failed)),
      );
      expect(rows).toEqual([]);
    });

    it('does not advise a replay on the receipt, including one that failed under the old text', async () => {
      const f = await fixture();
      const { id: fresh } = await f.unstorable();
      const old = await f.unstorable();
      await run((tx) =>
        tx
          .update(schema.inboundEvents)
          .set({
            error:
              'Mapping or connector processing failed; verify the connection and replay the delivery.',
          })
          .where(eq(schema.inboundEvents.id, old.id)),
      );
      for (const id of [fresh, old.id]) {
        const detail = await run((tx) => getInbound(tx, id));
        expect(detail.error).toMatch(/upload the ZIP again/i);
        expect(detail.error).not.toMatch(/replay the delivery/i);
      }
      const listed = await run((tx) =>
        listInbound(tx, { connection: f.connection, status: 'failed' }),
      );
      expect(listed.events.map((row) => row.error)).toEqual([
        expect.stringMatching(/upload the ZIP again/i),
        expect.stringMatching(/upload the ZIP again/i),
      ]);
    });

    it('leaves an upload with text it can repair recording no warning', async () => {
      const f = await fixture();
      const batchId = 'c'.repeat(64);
      await f.unstorable(batchId);
      expect(await f.warnings()).toHaveLength(1);
      const importBatch = (input: Parameters<typeof importSlackExportBatch>[1]) =>
        run((tx) => importSlackExportBatch(tx, input, { type: 'user' }));
      const receipt = await importBatch({
        id: f.connection,
        batchId,
        observedAt: '2026-01-01T00:00:00.000Z',
        kind: 'users',
        usersComplete: true,
        records: [{ id: 'UOK', is_bot: false, real_name: 'Ok \ud83d Person' }],
      });
      await processInbound(t.db, workspace, receipt.inbound_event_id);
      expect(await f.warnings()).toEqual([]);
    });
  });
});

// These refusals must happen before taking the workspace fence or parsing fan-out.
describe('Slack export upload parser bounds', () => {
  const noDatabase = {} as import('@ocmgr/db').TenantTx;
  const base = {
    id: '00000000-0000-4000-8000-000000000001',
    batchId: 'a'.repeat(64),
    observedAt: '2026-01-01T00:00:00.000Z',
    kind: 'messages' as const,
    channel: { id: 'CTEST', name: 'general' },
  };
  it.each([
    { user: 'U'.repeat(300_000) },
    { ts: '1'.repeat(300_000) },
    { thread_ts: { nested: 'not a timestamp' } },
    { reactions: [{ name: 'x'.repeat(300_000), users: Array(2000).fill('U1') }] },
    { reactions: [{ name: 'heart', users: ['U'.repeat(300_000)] }] },
    { user: 'U1\ud83d' },
    { user: `U1${String.fromCharCode(0)}` },
    { ts: `1700000000.00000${String.fromCharCode(0)}` },
    { reactions: [{ name: 'he\ud83dart', users: ['U1'] }] },
    { reactions: [{ name: 'heart', users: ['U\ud83d'] }] },
  ])('rejects amplifiable fields before accessing the database', async (overrides) => {
    const input = {
      ...base,
      records: [{ user: 'U1', ts: '1700000000.000001', ...overrides }],
    };
    expect(Buffer.byteLength(JSON.stringify(input))).toBeLessThan(768 * 1024);
    await expect(importSlackExportBatch(noDatabase, input, { type: 'user' })).rejects.toMatchObject(
      {
        code: 'USAGE',
        message: 'This batch contains invalid Slack export records.',
      },
    );
  });
  it('refuses an identifier it could only store by changing whose it is', async () => {
    await expect(
      importSlackExportBatch(
        noDatabase,
        { ...base, kind: 'users', channel: undefined, records: [{ id: 'U1\ud83d' }] },
        { type: 'user' },
      ),
    ).rejects.toMatchObject({ code: 'USAGE' });
    await expect(
      importSlackExportBatch(
        noDatabase,
        {
          ...base,
          channel: { id: 'CTEST', name: 'gen\ud83d' },
          records: [{ user: 'U1', ts: '1700000000.000001' }],
        },
        { type: 'user' },
      ),
    ).rejects.toMatchObject({ code: 'USAGE' });
  });
  it('bounds total fan-out across multiple messages with a splittable refusal', async () => {
    const input = {
      ...base,
      records: Array.from({ length: 12 }, (_, index) => ({
        user: 'U1',
        ts: `17000000${String(index).padStart(2, '0')}.000001`,
        reactions: [{ name: 'heart', users: Array(700).fill('U2') }],
      })),
    };
    await expect(importSlackExportBatch(noDatabase, input, { type: 'user' })).rejects.toMatchObject(
      {
        code: 'USAGE',
        hint: 'SLACK_EXPORT_BATCH_TOO_LARGE',
      },
    );
  });
  it('marks raw-size refusals as splittable', async () => {
    await expect(
      importSlackExportBatch(
        noDatabase,
        { ...base, records: [{ text: 'x'.repeat(768 * 1024) }] },
        { type: 'user' },
      ),
    ).rejects.toMatchObject({ code: 'USAGE', hint: 'SLACK_EXPORT_BATCH_TOO_LARGE' });
  });
});
