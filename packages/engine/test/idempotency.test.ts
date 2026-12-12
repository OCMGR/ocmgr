import { randomUUID } from 'node:crypto';
import { schema, type TenantTx } from '@ocmgr/db';
import { recordEvent, redactOutboundEvents } from '@ocmgr/events';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  addNote,
  addNoteWithMentions,
  idempotentPost,
  idempotentWrite,
  redactMember,
  sweepToolIdempotency,
} from '../src/index.js';

describe.skipIf(databaseUrl() === null)('tool idempotency receipts', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  const request = {
    tool: 'test',
    actor: { type: 'user' as const, id: 'alice' },
    key: 'event:workflow',
    input: { a: 1, b: 2 },
  };
  it('normalizes input, scopes principal/tool/workspace and rolls back local writes with receipts', async () => {
    const ws = await seedWorkspace(t.system),
      other = await seedWorkspace(t.system);
    let writes = 0;
    const write = async () => ({ id: ++writes });
    const run = (workspace: string, req = request) =>
      t.db.tenant(workspace, (tx) => idempotentWrite(tx, req, write));
    expect(await run(ws)).toEqual({ id: 1, replayed: false, idempotency_replayed: false });
    expect(await run(ws, { ...request, input: { b: 2, a: 1 } })).toEqual({
      id: 1,
      replayed: true,
      idempotency_replayed: true,
    });
    expect(await run(ws, { ...request, input: { a: 2, b: 2 } })).toMatchObject({
      id: 1,
      replayed: true,
      input_differed: true,
    });
    expect(writes).toBe(1);
    expect((await run(ws, { ...request, actor: { type: 'user', id: 'bob' } })).id).toBe(2);
    expect((await run(ws, { ...request, tool: 'other' })).id).toBe(3);
    expect((await run(other)).id).toBe(4);
    await expect(
      t.db.tenant(ws, async (tx) => {
        await idempotentWrite(tx, { ...request, key: 'rollback' }, write);
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.toolIdempotency))).toHaveLength(3);
    await expect(t.db.tenant(ws, (tx) => tx.delete(schema.toolIdempotency))).rejects.toMatchObject({
      cause: { code: '42501' },
    });
    expect(await t.db.tenant(other, (tx) => tx.select().from(schema.toolIdempotency))).toHaveLength(
      1,
    );
    await expect(
      t.db.tenant(other, (tx) =>
        tx.insert(schema.toolIdempotency).values({
          workspaceId: ws,
          tool: 'bad',
          principal: 'bad',
          keyHash: 'bad',
          inputHash: 'bad',
        }),
      ),
    ).rejects.toThrow();
  });
  it('derives event keys per tool, principal and client, separates workflows and refuses unavailable events', async () => {
    const ws = await seedWorkspace(t.system),
      other = await seedWorkspace(t.system);
    const run = <T>(fn: (tx: TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
    const memberId = randomUUID();
    const event = await run((tx) =>
      recordEvent(tx, {
        topic: 'member.created',
        data: { member_id: memberId, sources: ['github'] },
      }),
    );
    const foreign = await t.db.tenant(other, (tx) =>
      recordEvent(tx, { topic: 'member.created', data: { member_id: randomUUID(), sources: [] } }),
    );
    let posts = 0;
    const post = async () => ({ id: ++posts });
    const req = {
      tool: 'send_member_card',
      actor: { type: 'user' as const, id: 'alice', clientId: 'oauth:chatgpt' },
      eventId: event.id,
      input: { text: 'Hello' },
    };
    const first = await idempotentPost(run, req, post);
    expect(
      await idempotentPost(run, { ...req, input: { text: 'Regenerated text' } }, post),
    ).toMatchObject({ id: first.id, replayed: true, input_differed: true });
    expect(posts).toBe(1);
    expect((await idempotentPost(run, { ...req, key: 'workflow-a' }, post)).id).toBe(2);
    expect((await idempotentPost(run, { ...req, key: 'workflow-b' }, post)).id).toBe(3);
    expect(
      (await idempotentPost(run, { ...req, key: 'workflow-a', input: { text: 'Again' } }, post)).id,
    ).toBe(2);
    expect(
      (await idempotentPost(run, { ...req, actor: { ...req.actor, id: 'bob' } }, post)).id,
    ).toBe(4);
    expect(
      (
        await idempotentPost(
          run,
          { ...req, actor: { ...req.actor, clientId: 'oauth:another' } },
          post,
        )
      ).id,
    ).toBe(5);
    expect((await idempotentPost(run, { ...req, tool: 'other-tool' }, post)).id).toBe(6);
    for (const eventId of [randomUUID(), foreign.id]) {
      await expect(idempotentPost(run, { ...req, eventId }, post)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    }
    await t.db.redactor(ws, (tx) => redactOutboundEvents(tx, [memberId], [], new Date()));
    await expect(idempotentPost(run, req, post)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(posts).toBe(6);
  });
  it('replays notes without validating regenerated mentions or sending another notification', async () => {
    const ws = await seedWorkspace(t.system);
    const run = <T>(fn: (tx: TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
    const member = await run(async (tx) => seedIdentity(tx, await seedConnection(tx)));
    let validations = 0,
      notifications = 0;
    const service = {
      validate: async () => ++validations === 1,
      notify: async () => {
        notifications++;
      },
    };
    const input = {
      targetType: 'member' as const,
      targetId: member.memberId,
      requestId: 'mention',
      body: 'First',
      mentions: ['alice'],
      idempotency_key: 'mentions',
    };
    const first = await addNoteWithMentions(run, input, request.actor, service);
    expect(
      await addNoteWithMentions(
        run,
        { ...input, body: 'Regenerated', mentions: ['departed-user'] },
        request.actor,
        service,
      ),
    ).toMatchObject({ id: first.id, body: 'First', replayed: true, input_differed: true });
    expect(validations).toBe(1);
    expect(notifications).toBe(1);
  });
  it('leases outward calls, recovers a crashed reservation, and prunes only expired receipts', async () => {
    const ws = await seedWorkspace(t.system);
    const run = <T>(fn: (tx: TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
    let finish!: () => void;
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    let posts = 0;
    const first = idempotentPost(run, request, async () => {
      posts++;
      started();
      await held;
      return { sent: true };
    });
    await ready;
    await expect(idempotentPost(run, request, async () => ({ sent: false }))).rejects.toThrow(
      'in progress',
    );
    finish();
    expect(await first).toEqual({ sent: true, replayed: false, idempotency_replayed: false });
    expect(
      await idempotentPost(run, request, async () => {
        posts++;
        return { sent: false };
      }),
    ).toEqual({ sent: true, replayed: true, idempotency_replayed: true });
    expect(posts).toBe(1);
    // Simulate a crash after posting but before completion: retry can duplicate.
    await run((tx) =>
      tx
        .update(schema.toolIdempotency)
        .set({ completedAt: null, result: null, leaseUntil: new Date(0) }),
    );
    await idempotentPost(run, request, async () => {
      posts++;
      return { sent: true };
    });
    expect(posts).toBe(2);
    expect(await t.db.sweeper(sweepToolIdempotency)).toBe(0);
    await run((tx) => tx.update(schema.toolIdempotency).set({ expiresAt: new Date(0) }));
    expect(await t.db.sweeper(sweepToolIdempotency)).toBe(1);
    expect(await run((tx) => tx.select().from(schema.toolIdempotency))).toHaveLength(0);
    await expect(
      t.db.sweeper((tx) => tx.execute(sql`select result from tool_idempotency`)),
    ).rejects.toMatchObject({ cause: { code: '42501' } });
  });
  it('reuses expired keys without pruning and creates a fresh note receipt', async () => {
    const ws = await seedWorkspace(t.system);
    const run = <T>(fn: (tx: TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
    const member = await run(async (tx) => seedIdentity(tx, await seedConnection(tx)));
    const input = {
      targetType: 'member' as const,
      targetId: member.memberId,
      body: 'First',
      requestId: 'expiry',
      idempotency_key: 'event:expired',
    };
    const first = await run((tx) => addNote(tx, input, request.actor));
    await run((tx) => tx.update(schema.toolIdempotency).set({ expiresAt: new Date(0) }));
    const second = await run((tx) => addNote(tx, { ...input, body: 'Second' }, request.actor));
    expect(second.id).not.toBe(first.id);
    expect(second.idempotency_replayed).toBe(false);
  });
  it('stores note IDs without text, replays per principal and cannot resurrect erased notes or sink results', async () => {
    const ws = await seedWorkspace(t.system);
    const run = <T>(fn: (tx: TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
    const member = await run(async (tx) => seedIdentity(tx, await seedConnection(tx)));
    const input = {
      targetType: 'member' as const,
      targetId: member.memberId,
      body: 'private note words',
      requestId: 'request',
      idempotency_key: 'event:note',
    };
    const first = await run((tx) => addNote(tx, input, request.actor));
    expect(await run((tx) => addNote(tx, input, request.actor))).toEqual({
      ...first,
      replayed: true,
      idempotency_replayed: true,
    });
    const other = await run((tx) => addNote(tx, input, { type: 'user', id: 'bob' }));
    expect(other.id).not.toBe(first.id);
    const receipts = await run((tx) => tx.select().from(schema.toolIdempotency));
    expect(JSON.stringify(receipts)).not.toContain(input.body);
    expect(receipts.map((row) => row.result)).toContainEqual({ id: first.id });
    await idempotentPost(run, { ...request, tool: 'send_sink_test' }, async () => ({
      properties: { name: 'private name' },
    }));
    let finish!: () => void;
    let started!: () => void;
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const lateRequest = { ...request, tool: 'send_sink_test', key: 'late' };
    const late = idempotentPost(run, lateRequest, async () => {
      started();
      await held;
      return { properties: { name: 'private late name' } };
    });
    await ready;
    await redactMember(t.db, ws, { memberId: member.memberId, reason: 'erasure test' });
    finish();
    await late;
    await expect(idempotentPost(run, lateRequest, async () => ({ sent: true }))).rejects.toThrow(
      'erased',
    );
    expect((await run((tx) => addNote(tx, input, request.actor))).body).toBeNull();
    await expect(
      idempotentPost(run, { ...request, tool: 'send_sink_test' }, async () => ({ sent: true })),
    ).rejects.toThrow('erased');
    expect(
      JSON.stringify(
        await run((tx) =>
          tx
            .select()
            .from(schema.toolIdempotency)
            .where(eq(schema.toolIdempotency.tool, 'send_sink_test')),
        ),
      ),
    ).not.toContain('private');
  });
  it('prevents the sweeper from deleting an unexpired receipt with a tenant GUC', async () => {
    const ws = await seedWorkspace(t.system);
    const run = <T>(fn: (tx: TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
    await run((tx) =>
      tx.insert(schema.toolIdempotency).values({
        tool: 'send_member_card',
        principal: 'user:reviewer',
        keyHash: 'test-key',
        inputHash: 'test-input',
      }),
    );
    const visible = await t.db.sweeper(async (tx) => {
      await tx.execute(sql`select set_config('app.workspace_id', ${ws}, true)`);
      return tx.execute(sql`select key_hash from tool_idempotency`);
    });
    const removed = await t.db.sweeper(async (tx) => {
      await tx.execute(sql`select set_config('app.workspace_id', ${ws}, true)`);
      return tx.execute(sql`delete from tool_idempotency returning key_hash`);
    });
    expect(removed.rows).toHaveLength(0);
    expect(visible.rows).toHaveLength(0);
  });
});
