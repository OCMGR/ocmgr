import { randomBytes, randomUUID } from 'node:crypto';
import { createDb, lockWorkspace, schema } from '@ocmgr/db';
import {
  actCallKey,
  createGatewayServer,
  deleteGatewayServer,
  gatewayCallTool,
  gatewayServerRow,
  redactMember,
  setAgentPrivacyMode,
  setGatewayPolicy,
  sweepActJournal,
} from '@ocmgr/engine';
import { ActOutput } from '@ocmgr/mcp';
import { rotateWorkspace } from '@ocmgr/vault';
import { eq, sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  userActor,
} from '../../../packages/db/test/harness.js';
import { gatewayUpstream } from './gateway-upstream.js';
import { databaseUrl } from './harness.js';
import { callMcp } from './oauth-client.js';
import { type OAuthHarness, oauthHarness } from './oauth-harness.js';

/** Authenticated hosted MCP plus two real in-process SDK vendors; never external I/O. */
describe.skipIf(databaseUrl() === null)('act hosted gateway scripts', () => {
  let h: OAuthHarness;
  let one: Awaited<ReturnType<typeof gatewayUpstream>>;
  let two: Awaited<ReturnType<typeof gatewayUpstream>>;
  let member: string, erase: string, first: string, second: string;
  const old = {
    keys: process.env.OCMGR_MASTER_KEYS,
    egress: process.env.OCMGR_EGRESS_PRIVATE,
    secret: process.env.OCMGR_AUTH_SECRET,
  };
  const address = 'known@example.com';
  const ref = (id = member) => `{{datum:${id}.email}}`;
  beforeAll(async () => {
    process.env.OCMGR_MASTER_KEYS = `test:${randomBytes(32).toString('base64')}`;
    process.env.OCMGR_EGRESS_PRIVATE = 'allow';
    process.env.OCMGR_AUTH_SECRET = 'act-test-only-signing-secret';
    h = await oauthHarness();
    one = await gatewayUpstream({ idempotency: 'idempotency_key' });
    two = await gatewayUpstream({ idempotency: 'idempotencyKey' });
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      const connection = await seedConnection(tx);
      const run = await seedIngestRun(tx, connection);
      for (const [externalId, email] of [
        ['member', address],
        ['erase', 'erase@example.com'],
      ] as const) {
        const identity = await seedIdentity(tx, connection, { externalId: externalId });
        if (externalId === 'member') member = identity.memberId;
        else erase = identity.memberId;
        await tx.insert(schema.observations).values({
          identityId: identity.id,
          ingestRunId: run,
          field: 'email',
          value: email,
          valueNorm: email,
          verified: true,
          observedAt: new Date(),
        });
        await tx
          .insert(schema.identityKeys)
          .values({ identityId: identity.id, kind: 'email', value: email });
      }
      await setAgentPrivacyMode(tx, 'pseudonymous');
      for (const [slug, url] of [
        ['one', one.url],
        ['two', two.url],
      ] as const) {
        const row = await createGatewayServer(
          tx,
          {
            slug: slug,
            display_name: slug,
            url: url,
            policy: {
              fields: ['email'],
              tools: ['create_redeem_link', 'list_recipients'],
              act_only: true,
            },
          },
          userActor,
        );
        if (slug === 'one') first = row.id;
        else second = row.id;
      }
    });
  });
  afterAll(async () => {
    await one?.close();
    await two?.close();
    await h?.close();
    for (const [key, value] of Object.entries({
      OCMGR_MASTER_KEYS: old.keys,
      OCMGR_EGRESS_PRIVATE: old.egress,
      OCMGR_AUTH_SECRET: old.secret,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const call = async (input: Record<string, unknown>, token?: string) => {
    const response = await callMcp(h.resource, token ?? h.apiKey, {
      method: 'tools/call',
      params: { name: 'act', arguments: input },
    });
    expect(response.status).toBe(200);
    const result = response.body.result as { content: { text: string }[]; isError?: boolean };
    expect(result.isError, JSON.stringify(response.body)).not.toBe(true);
    return ActOutput.parse(JSON.parse(result.content[0]?.text ?? 'null'));
  };
  const journal = () => h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.actJournal));
  const audits = () =>
    h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'member.fields_resolved')),
    );
  it('accepts both UUID-shaped and long hexadecimal gateway slugs', async () => {
    for (const slug of [randomUUID(), 'b'.repeat(36)]) {
      const row = await h.t.db.tenant(h.workspaceId, (tx) =>
        createGatewayServer(
          tx,
          { slug, display_name: slug, url: one.url, policy: { tools: ['create_redeem_link'] } },
          userActor,
        ),
      );
      try {
        for (const name of [slug, row.id]) {
          const result = await call({
            code: `return await ocmgr.gatewayHelp('${name}', 'create_redeem_link')`,
            dry_run: true,
          });
          expect(result.value).toMatchObject({ name: 'create_redeem_link' });
        }
      } finally {
        await h.t.db.tenant(h.workspaceId, (tx) => deleteGatewayServer(tx, row.id, userActor));
      }
    }
  });
  it('enforces write scope and act_only on direct transport, while compact write discovery includes act', async () => {
    const read = await h.mint('act-reader', ['read']);
    const denied = await callMcp(h.resource, read, {
      method: 'tools/call',
      params: { name: 'act', arguments: { code: 'return 1', dry_run: true } },
    });
    expect(denied.status).toBe(403);
    const direct = await callMcp(`${h.resource}/gateway/one`, h.apiKey, {
      method: 'tools/call',
      params: { name: 'create_redeem_link', arguments: { email: ref(), pack: 'hoodie' } },
    });
    expect(JSON.stringify(direct.body)).toContain('act_only');
    expect(one.state.calls).toHaveLength(0);
    const listed = await callMcp(h.resource, h.apiKey, { method: 'tools/list', params: {} });
    expect(listed.body).toMatchObject({
      result: { tools: expect.arrayContaining([expect.objectContaining({ name: 'act' })]) },
    });
    expect(JSON.stringify(listed.body)).not.toContain('create_redeem_link');
  });
  it('discovers live vendor bindings, plans without disclosure and redacts two-vendor results, logs, checkpoints and journal', async () => {
    const code = `const names=await ocmgr.gatewaySearch('link',{server:'one'}); const help=await ocmgr.gatewayHelp('two','create_redeem_link'); const a=await ocmgr.gateway('one','create_redeem_link',{email:'${ref()}',pack:'hoodie'}); const b=await ocmgr.gateway('two','create_redeem_link',{email:'${ref()}',pack:'cap'}); console.log(a,b); ocmgr.checkpoint({a,b}); return {partial:true,names,help,a,b};`;
    const before = (await audits()).length;
    const dry = await call({ code, dry_run: true });
    expect(dry.plan).toHaveLength(2);
    expect(await audits()).toHaveLength(before);
    expect(await journal()).toHaveLength(0);
    expect(one.state.calls).toHaveLength(0);
    const actual = await call({ code, plan_hash: dry.plan_hash });
    expect(actual.error).toBeUndefined();
    expect(actual.stats).toMatchObject({ gatewayCalls: 2, membersResolved: 1 });
    expect(actual.continuation).toBeTruthy();
    expect(JSON.stringify(actual)).not.toContain(address);
    expect(
      Buffer.from(actual.continuation?.split('.')[0] ?? '', 'base64url').toString(),
    ).not.toContain(address);
    expect(one.state.calls[0]?.args).toMatchObject({
      email: address,
      idempotency_key: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(two.state.calls[0]?.args).toMatchObject({
      email: address,
      idempotencyKey: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    const rows = await journal();
    expect(rows).toHaveLength(2);
    expect(JSON.stringify(rows)).not.toContain(address);
    expect(rows[0]?.memberIds).toContain(member);
    expect(await audits()).toHaveLength(before + 2);
    // Same script replays both journal entries without new disclosures or upstream calls.
    const replay = await call({
      code,
      continuation: actual.continuation,
      plan_hash: dry.plan_hash,
    });
    expect(replay.error).toBeUndefined();
    expect(one.state.calls).toHaveLength(1);
    expect(two.state.calls).toHaveLength(1);
    expect(await audits()).toHaveLength(before + 2);
  });
  it('preserves a caller idempotency key, enforces the plan at runtime and serves REST as an agent channel', async () => {
    const code = `return await ocmgr.gateway('two','create_redeem_link',{email:'${ref()}',pack:'cap',idempotencyKey:'caller-key'});`;
    const response = await fetch(`${h.url}/v1/act`, {
      method: 'POST',
      headers: { authorization: `Bearer ${h.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(JSON.stringify(await response.json())).not.toContain(address);
    expect(two.state.calls.at(-1)?.args).toMatchObject({ idempotencyKey: 'caller-key' });
    const read = await h.mint('rest-reader', ['read']);
    expect(
      (
        await fetch(`${h.url}/v1/act`, {
          method: 'POST',
          headers: { authorization: `Bearer ${read}`, 'content-type': 'application/json' },
          body: JSON.stringify({ code }),
        })
      ).status,
    ).toBe(403);
    const branch = `const r=await ocmgr.gateway('one','create_redeem_link',{email:'${ref()}',pack:'x'}); if(!r.result.dryRun) await ocmgr.gateway('two','create_redeem_link',{email:'${ref()}',pack:'x'});`;
    const plan = await call({ code: branch, dry_run: true });
    const count = two.state.calls.length;
    expect((await call({ code: branch, plan_hash: plan.plan_hash })).error?.code).toBe('CONFLICT');
    expect(two.state.calls).toHaveLength(count);
  });
  it('refuses large implicit plans and runtime member crossings before forwarding', async () => {
    await h.t.db.tenant(h.workspaceId, (tx) =>
      setGatewayPolicy(
        tx,
        first,
        {
          fields: ['email'],
          tools: ['create_redeem_link', 'list_recipients'],
          act_only: true,
          require_plan_over: 1,
        },
        userActor,
      ),
    );
    const calls = one.state.calls.length;
    try {
      const code = `await ocmgr.gateway('one','create_redeem_link',{email:'${ref()}',pack:'x'}); return await ocmgr.gateway('one','create_redeem_link',{email:'${ref(erase)}',pack:'x'});`;
      expect((await call({ code })).error?.code).toBe('FORBIDDEN');
      expect(one.state.calls).toHaveLength(calls);
      const dry = await call({ code, dry_run: true });
      expect((await call({ code, plan_hash: dry.plan_hash })).error).toBeUndefined();
      expect(one.state.calls).toHaveLength(calls + 2);
      const branched = `const r=await ocmgr.gateway('one','create_redeem_link',{email:'${ref()}',pack:'x'}); if(!r.result.dryRun) await ocmgr.gateway('one','create_redeem_link',{email:'${ref(erase)}',pack:'x'});`;
      expect((await call({ code: branched })).error?.message).toContain('ordinal 2');
      expect(one.state.calls).toHaveLength(calls + 3);
      const budget = await call({
        code: "for(let i=0;i<26;i++) await ocmgr.gateway('one','list_recipients',{});",
        dry_run: true,
      });
      expect(budget).toMatchObject({ partial: true, reason: 'LIMIT' });
      expect(one.state.calls).toHaveLength(calls + 3);
    } finally {
      await h.t.db.tenant(h.workspaceId, (tx) =>
        setGatewayPolicy(
          tx,
          first,
          {
            fields: ['email'],
            tools: ['create_redeem_link', 'list_recipients'],
            act_only: true,
          },
          userActor,
        ),
      );
    }
  });
  it('nulls journal results on erasure and refuses replay and later references', async () => {
    // Gateway errors are guest data. Return the result as well as checkpointing it:
    // the signed continuation encodes the checkpoint, so searching its text misses errors.
    const code = `const result=await ocmgr.gateway('one','create_redeem_link',{email:'${ref(erase)}',pack:'x'}); ocmgr.checkpoint(result); return {partial:true,result};`;
    const initial = await call({ code });
    expect(initial.error).toBeUndefined();
    expect(initial.value).toMatchObject({ result: { ok: true } });
    await redactMember(h.t.db, h.workspaceId, {
      memberId: erase,
      reason: 'act erasure test',
      actor: userActor,
    });
    const rows = (await journal()).filter((r) => r.memberIds.includes(erase));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.result === null)).toBe(true);
    const before = one.state.calls.length;
    const replay = await call({ code, continuation: initial.continuation });
    expect(replay.value).toMatchObject({ result: { ok: false, error: { code: 'CONFLICT' } } });
    expect(replay.stats.membersResolved).toBe(0);
    const later = await call({ code });
    expect(later.value).toMatchObject({ result: { ok: false, error: { code: 'CONFLICT' } } });
    expect(later.stats.membersResolved).toBe(0);
    expect(one.state.calls).toHaveLength(before);
  });
  it('finishes concurrent gateway calls and replays on a two-connection pool', async () => {
    const pool = new pg.Pool({ connectionString: h.t.url, max: 2, connectionTimeoutMillis: 1500 });
    const db = createDb(pool);
    try {
      const row = await db.tenant(h.workspaceId, (tx) => gatewayServerRow(tx, first));
      const runKey = randomUUID();
      const invoke = (ordinal: number) =>
        gatewayCallTool(db, h.workspaceId, row, 'list_recipients', {}, userActor, {
          runKey,
          ordinal,
          beforeResolve: async () => {
            await db.keyResolution((tx) => tx.execute(sql`select 1`));
          },
        });
      const before = one.state.calls.length;
      const results = await Promise.all([1, 2, 3].map(invoke));
      expect(results).toHaveLength(3);
      const receipts = (await journal()).filter((receipt) => receipt.runKey === runKey);
      expect(receipts).toHaveLength(3);
      for (const receipt of receipts) {
        expect(receipt.serverGeneration).toBe(row.tokenVersion);
        expect(receipt.ephemeralTokens).toHaveLength(2);
        for (const token of receipt.ephemeralTokens ?? [])
          expect(JSON.stringify(receipt.result)).toContain(`{{datum:x_${token}}}`);
      }
      expect(one.state.calls).toHaveLength(before + 3);
      expect(await Promise.all([1, 2, 3].map(invoke))).toEqual(results);
      expect(one.state.calls).toHaveLength(before + 3);
    } finally {
      await pool.end();
    }
  });
  it.each(['replay', 'forward'] as const)(
    'finishes live authorization beside a writer during %s',
    async (phase) => {
      const pool = new pg.Pool({
        connectionString: h.t.url,
        max: 2,
        connectionTimeoutMillis: 1500,
      });
      const db = createDb(pool);
      const row = await h.t.db.tenant(h.workspaceId, (tx) => gatewayServerRow(tx, first));
      const lists = one.state.lists;
      const accessDb = createDb(pool);
      let entered!: () => void, proceed!: () => void;
      const replayLocked = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const writerQueued = new Promise<void>((resolve) => {
        proceed = resolve;
      });
      const call = gatewayCallTool(db, h.workspaceId, row, 'list_recipients', {}, userActor, {
        runKey: randomUUID(),
        ordinal: 1,
        beforeResolve: async () => {
          // The first check runs under the replay graph lock. The check after
          // live tool discovery runs under the forwarding server SHARE lock.
          if (phase === 'replay' || one.state.lists > lists) {
            entered();
            await writerQueued;
          }
          const roles = await Promise.all([
            accessDb.keyResolution((tx) => tx.execute(sql`select current_user as role`)),
            accessDb.tenant(h.workspaceId, (tx) => tx.execute(sql`select current_user as role`)),
          ]);
          expect(roles.map((result) => result.rows[0]?.role)).toEqual([
            'ocmgr_key_resolver',
            'ocmgr_app',
          ]);
        },
      });
      try {
        await Promise.race([
          replayLocked,
          call.then(() => {
            throw new Error('Call finished before the writer check');
          }),
        ]);
        const writer = db.tenant(h.workspaceId, async (tx) => {
          if (phase === 'replay') await lockWorkspace(tx);
          else await gatewayServerRow(tx, first, 'update');
        });
        proceed();
        const [result] = await Promise.all([call, writer]);
        expect(result.content).toEqual(expect.arrayContaining([expect.anything()]));
      } finally {
        proceed();
        await pool.end();
      }
    },
  );
  it('allows two calls in one workspace to overlap and orders policy changes after in-flight calls', async () => {
    const pool = new pg.Pool({ connectionString: h.t.url, max: 5 });
    const db = createDb(pool);
    let arrived = 0;
    let both!: () => void, release!: () => void;
    const started = new Promise<void>((resolve) => {
      both = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    one.state.beforeCall = async () => {
      if (++arrived === 2) both();
      await gate;
    };
    const row = await h.t.db.tenant(h.workspaceId, (tx) => gatewayServerRow(tx, first));
    const runKey = randomUUID();
    const pending = [1, 2].map((ordinal) =>
      gatewayCallTool(
        db,
        h.workspaceId,
        row,
        'create_redeem_link',
        { email: ref(), pack: `parallel-${ordinal}` },
        userActor,
        { runKey, ordinal },
      ),
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        started,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Calls did not overlap')), 10000);
        }),
      ]);
      let changed = false;
      const update = h.t.db
        .tenant(h.workspaceId, (tx) =>
          setGatewayPolicy(
            tx,
            first,
            {
              fields: ['email'],
              tools: ['create_redeem_link', 'list_recipients'],
              act_only: true,
            },
            userActor,
          ),
        )
        .then(() => {
          changed = true;
        });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(changed).toBe(false);
      release();
      await Promise.all(pending);
      await update;
      expect(changed).toBe(true);
    } finally {
      if (timer) clearTimeout(timer);
      release();
      one.state.beforeCall = undefined;
      await Promise.allSettled(pending);
      await pool.end();
    }
  });
  it('leaves room for another workspace while the default pool is serving slow gateways', async () => {
    const pool = new pg.Pool({ connectionString: h.t.url, connectionTimeoutMillis: 1500 });
    const db = createDb(pool);
    const other = await seedWorkspace(h.t.system);
    const server = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const created = await createGatewayServer(
        tx,
        {
          slug: 'headroom',
          display_name: 'Headroom',
          url: one.url,
          policy: { tools: ['create_redeem_link'] },
        },
        userActor,
      );
      return gatewayServerRow(tx, created.id);
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let arrived = 0;
    one.state.beforeCall = async () => {
      arrived++;
      await gate;
    };
    // Start all five guards after credential preparation, so waiting guards
    // cannot exhaust the client pool before an upstream call finishes.
    let ready = 0;
    let start!: () => void;
    const together = new Promise<void>((resolve) => {
      start = resolve;
    });
    const guarded: typeof db = {
      ...db,
      async gatewayGuard(ws, run) {
        if (++ready === 5) start();
        await together;
        if (!db.gatewayGuard) throw new Error('Missing gateway guard');
        return db.gatewayGuard(ws, run);
      },
    };
    const calls = Array.from({ length: 5 }, () =>
      gatewayCallTool(
        guarded,
        h.workspaceId,
        server,
        'create_redeem_link',
        { email: 'fixture@example.com', pack: 'test' },
        userActor,
      ),
    );
    try {
      await expect.poll(() => arrived, { timeout: 10000 }).toBeGreaterThanOrEqual(4);
      const rows = await db.tenant(other, (tx) =>
        tx.select({ id: schema.workspaces.id }).from(schema.workspaces),
      );
      expect(rows).toEqual([{ id: other }]);
      expect(arrived).toBe(4);
      release();
      await Promise.all(calls);
      expect(arrived).toBe(5);
    } finally {
      start();
      release();
      one.state.beforeCall = undefined;
      await Promise.allSettled(calls);
      await pool.end();
      await h.t.db.tenant(h.workspaceId, (tx) => deleteGatewayServer(tx, server.id, userActor));
    }
  });
  it('does not restore cleared gateway credentials when vault rotation waits for deletion', async () => {
    const server = await h.t.db.tenant(h.workspaceId, (tx) =>
      createGatewayServer(
        tx,
        {
          slug: 'credential-delete',
          display_name: 'Credential deletion',
          url: one.url,
          auth_mode: 'oauth2',
          credentials: { clientId: 'fixture', clientSecret: 'fixture-secret' },
        },
        userActor,
      ),
    );
    let locked: (() => void) | undefined, release: (() => void) | undefined;
    const acquired = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const deletion = h.t.db.tenant(h.workspaceId, async (tx) => {
      await gatewayServerRow(tx, server.id, 'update');
      locked?.();
      await gate;
      await deleteGatewayServer(tx, server.id, userActor);
    });
    await acquired;
    const rotation = h.t.db.tenant(h.workspaceId, (tx) => rotateWorkspace(tx));
    try {
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      release?.();
    }
    await Promise.all([deletion, rotation]);
    const [row] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.gatewayServers).where(eq(schema.gatewayServers.id, server.id)),
    );
    expect(row?.credentialsEnc).toBeNull();
    expect(row?.deletedAt).not.toBeNull();
  });
  it('enforces tenant isolation, narrow role grants and thirty-day retention', async () => {
    const other = await h.workspace('act other workspace');
    expect(await h.t.db.tenant(other, (tx) => tx.select().from(schema.actJournal))).toEqual([]);
    await expect(
      h.t.db.sweeper((tx) => tx.execute(sql`select result from act_journal`)),
    ).rejects.toMatchObject({ cause: { code: '42501' } });
    await expect(
      h.t.db.tenant(h.workspaceId, (tx) => tx.execute(sql`delete from act_journal`)),
    ).rejects.toMatchObject({ cause: { code: '42501' } });
    const key = randomUUID();
    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.insert(schema.actJournal).values({
        runKey: key,
        ordinal: 1,
        callKey: actCallKey(key, 1, second, 'test', {}),
        serverId: second,
        tool: 'test',
        memberIds: [],
        result: { content: [] },
        createdAt: new Date(Date.now() - 31 * 86400000),
      }),
    );
    expect(await h.t.db.sweeper(sweepActJournal)).toBe(1);
    expect(await h.t.db.sweeper(sweepActJournal)).toBe(0);
    expect((await journal()).length).toBeGreaterThan(0);
  });
});
