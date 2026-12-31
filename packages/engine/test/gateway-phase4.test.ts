import { randomBytes, randomUUID } from 'node:crypto';
import { link, schema } from '@ocmgr/db';
import { rotateWorkspace } from '@ocmgr/vault';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  linkMeta,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import { actCallKey } from '../src/act-journal.js';
import {
  createGatewayServer,
  gatewayServerRow,
  previewResolution,
  updateGatewayServer,
} from '../src/gateway.js';
import {
  ephemeralRow,
  ephemeralValue,
  storeEphemeralReferences,
  sweepEphemeralReferences,
} from '../src/gateway-ephemeral.js';
import { findReferences, parseGatewayPolicy, resolveReferences } from '../src/gateway-resolve.js';
import { gatewayCallTool, replaceGatewayArguments } from '../src/gateway-transport.js';
import { redactMember } from '../src/redact.js';

describe.skipIf(databaseUrl() === null)('Phase 4 ephemeral lifecycle', () => {
  let t: TestDatabase;
  let oldKey: string | undefined;
  beforeAll(async () => {
    oldKey = process.env.OCMGR_MASTER_KEYS;
    process.env.OCMGR_MASTER_KEYS = `test:${randomBytes(32).toString('base64')}`;
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    if (oldKey === undefined) delete process.env.OCMGR_MASTER_KEYS;
    else process.env.OCMGR_MASTER_KEYS = oldKey;
  });
  async function fixture() {
    const ws = await seedWorkspace(t.system);
    return t.db.tenant(ws, async (tx) => {
      const created = await createGatewayServer(
        tx,
        {
          slug: 'vendor',
          display_name: 'Vendor',
          url: 'https://vendor.example/mcp',
          policy: { fields: ['email', 'phone'], embed: true, tools: ['send'] },
        },
        userActor,
      );
      const createdOther = await createGatewayServer(
        tx,
        { slug: 'other', display_name: 'Other', url: 'https://other.example/mcp' },
        userActor,
      );
      const values = [
        { kind: 'email' as const, value: 'unknown@example.test' },
        { kind: 'phone' as const, value: '+44 20 1234 5678' },
      ];
      const server = await gatewayServerRow(tx, created.id);
      const other = await gatewayServerRow(tx, createdOther.id);
      const tokens = await storeEphemeralReferences(tx, server, values);
      return { ws, server, other, values, tokens };
    });
  }
  it('expires references on retarget and masks late responses from the previous endpoint', async () => {
    const f = await fixture();
    const token = findReferences([...f.tokens.values()][0])[0]?.token as string;
    await t.db.tenant(f.ws, async (tx) => {
      await updateGatewayServer(tx, { id: f.server.id, display_name: 'Renamed' }, userActor);
      expect((await ephemeralRow(tx, f.server.id, token)).token).toBe(token);
      await updateGatewayServer(
        tx,
        { id: f.server.id, url: 'https://replacement.example/mcp' },
        userActor,
      );
      expect((await storeEphemeralReferences(tx, f.server, f.values)).size).toBe(0);
      const current = await gatewayServerRow(tx, f.server.id);
      expect(await storeEphemeralReferences(tx, current, f.values)).not.toEqual(f.tokens);
    });
    await expect(t.db.tenant(f.ws, (tx) => ephemeralRow(tx, f.server.id, token))).rejects.toThrow(
      'expired',
    );
    expect(await t.db.sweeper(sweepEphemeralReferences)).toBe(f.tokens.size);
  });
  it('rotates live references while the sweeper commits an expired reference deletion', async () => {
    const f = await fixture();
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.ephemeralRefs)
        .set({ expiresAt: new Date(0) })
        .where(eq(schema.ephemeralRefs.kind, 'phone')),
    );
    let rotation: ReturnType<typeof rotateWorkspace> | undefined;
    await t.db.sweeper(async (tx) => {
      expect(await sweepEphemeralReferences(tx)).toBe(1);
      const {
        rows: [session],
      } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      rotation = t.db.tenant(f.ws, (tenant) => rotateWorkspace(tenant));
      await expect
        .poll(
          async () => {
            const { rows } = await t.superuser.query<{ blocked: boolean }>(
              'select exists(select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))) as blocked',
              [session?.pid],
            );
            return rows[0]?.blocked;
          },
          { timeout: 5000 },
        )
        .toBe(true);
    });
    expect(await rotation).toMatchObject({ values: 2 }); // live email and vault canary
    await t.db.tenant(f.ws, async (tx) => {
      const [live] = await tx.select().from(schema.ephemeralRefs);
      if (!live) throw new Error('Missing live reference after rotation');
      expect(live.kind).toBe('email');
      expect(await ephemeralValue(tx, live)).toBe('unknown@example.test');
      expect(
        await storeEphemeralReferences(
          tx,
          f.server,
          f.values.filter((v) => v.kind === 'email'),
        ),
      ).toEqual(
        new Map([['email:unknown@example.test', f.tokens.get('email:unknown@example.test')]]),
      );
    });
  });
  it('encrypts, deduplicates, survives DEK rotation and resolves only with same-server policy', async () => {
    const f = await fixture();
    const reference = f.tokens.get('email:unknown@example.test') as string;
    const token = findReferences(reference)[0]?.token as string;
    await t.db.tenant(f.ws, async (tx) => {
      const row = await ephemeralRow(tx, f.server.id, token);
      expect(row.valueEnc.includes(Buffer.from('unknown@example.test'))).toBe(false);
      expect(row.valueHash).toMatch(/^[a-f0-9]{64}$/);
      expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBeCloseTo(86400000, -2);
      expect(await ephemeralValue(tx, row)).toBe('unknown@example.test');
      expect(await storeEphemeralReferences(tx, f.server, f.values)).toEqual(f.tokens);
      const phone = f.tokens.get('phone:+44 20 1234 5678') as string;
      const phoneResolved = await resolveReferences(
        tx,
        findReferences(phone),
        f.server.id,
        parseGatewayPolicy(f.server.policy),
        'send',
      );
      expect(replaceGatewayArguments(phone, phoneResolved.replacements)).toBe('+44 20 1234 5678');
      const text = `To ${reference} and ${reference}`;
      const resolved = await resolveReferences(
        tx,
        findReferences({ text }, true),
        f.server.id,
        parseGatewayPolicy(f.server.policy),
        'send',
      );
      expect(replaceGatewayArguments({ text }, resolved.replacements)).toEqual({
        text: 'To unknown@example.test and unknown@example.test',
      });
      expect(resolved.members).toEqual([]);
      // Each token is resolved and recorded once, however often it appears.
      expect(resolved.ephemeral).toEqual([{ token, kind: 'email' }]);
      const preview = await previewResolution(tx, {
        server: f.server.id,
        tool: 'send',
        arguments: { text },
      });
      expect(preview).toMatchObject({
        would_call: true,
        distinct_members: 0,
        references: [{ token, position: { start: 3, end: 3 + reference.length } }, { token }],
      });
      expect(JSON.stringify(preview)).not.toContain('unknown@example.test');
    });
    for (const [server, policy] of [
      [f.other.id, f.server.policy],
      [f.server.id, parseGatewayPolicy({ fields: [] })],
    ] as const)
      await expect(
        t.db.tenant(f.ws, (tx) =>
          resolveReferences(
            tx,
            findReferences(reference),
            server,
            parseGatewayPolicy(policy),
            'send',
          ),
        ),
      ).rejects.toThrow();
    await expect(
      t.db.tenant(f.ws, (tx) => ephemeralRow(tx, f.server.id, 'a'.repeat(32))),
    ).rejects.toThrow('unknown');
    await t.db.tenant(f.ws, (tx) => rotateWorkspace(tx));
    expect(
      await t.db.tenant(f.ws, (tx) => storeEphemeralReferences(tx, f.server, f.values)),
    ).toEqual(f.tokens);
    await t.db.tenant(f.ws, (tx) =>
      tx.update(schema.ephemeralRefs).set({ expiresAt: new Date(0) }),
    );
    await expect(t.db.tenant(f.ws, (tx) => ephemeralRow(tx, f.server.id, token))).rejects.toThrow(
      'expired',
    );
    expect(await t.db.sweeper(sweepEphemeralReferences)).toBe(2);
  });
  it('erases a previously unknown address and invalidates memberless journal results', async () => {
    const f = await fixture();
    const member = await t.db.tenant(f.ws, async (tx) => {
      const connection = await seedConnection(tx);
      const person = await seedIdentity(tx, connection, { externalId: 'later-known' });
      const run = await seedIngestRun(tx, connection);
      await tx.insert(schema.observations).values({
        identityId: person.id,
        ingestRunId: run,
        field: 'email',
        value: 'UNKNOWN@example.test',
        observedAt: new Date(),
      });
      await tx.insert(schema.actJournal).values({
        runKey: randomUUID(),
        ordinal: 1,
        callKey: randomUUID(),
        serverId: f.server.id,
        tool: 'send',
        memberIds: [],
        result: { ok: true },
      });
      return person;
    });
    expect(member.id).not.toBe(member.memberId);
    await t.db.redactor(f.ws, async (tx) => {
      expect(
        (
          await tx.execute(
            sql`select current_user as role, current_setting('app.workspace_id') as workspace`,
          )
        ).rows,
      ).toEqual([{ role: 'ocmgr_redactor', workspace: f.ws }]);
      expect(
        await tx
          .select({
            identityId: schema.observations.identityId,
            value: schema.observations.value,
            valueNorm: schema.observations.valueNorm,
          })
          .from(schema.observations),
      ).toEqual([{ identityId: member.id, value: 'UNKNOWN@example.test', valueNorm: null }]);
    });
    await redactMember(t.db, f.ws, {
      memberId: member.memberId,
      reason: 'Phase 4 erasure',
      actor: userActor,
    });
    await t.db.tenant(f.ws, async (tx) => {
      const rows = await tx.select().from(schema.ephemeralRefs);
      expect(rows.map((r) => r.kind)).toEqual(['phone']);
      expect((await tx.select().from(schema.actJournal))[0]?.result).toBeNull();
    });
  });
  it.each(['profile', 'custom', 'waiting'] as const)(
    'erases canonical matches from %s values across servers, including expired references',
    async (source) => {
      const f = await fixture();
      const untouched = await fixture();
      const member = await t.db.tenant(f.ws, async (tx) => {
        const connection = await seedConnection(tx);
        const person = await seedIdentity(tx, connection);
        const contact = 'UNKNOWN@example.test / +44-20-1234-5678';
        if (source === 'profile') {
          await tx.insert(schema.memberProfiles).values({
            memberId: person.memberId,
            attrs: { contact },
          });
        } else {
          const fieldId = randomUUID();
          await tx
            .insert(schema.customFields)
            .values({ id: fieldId, key: 'contact', name: 'Contact' });
          await tx
            .insert(schema.memberCustomValues)
            .values({ memberId: person.memberId, fieldId, value: contact });
          if (source === 'waiting') {
            // Merged into somebody with another value: theirs shows.
            const other = await seedIdentity(tx, connection, {
              memberCreatedAt: new Date(Date.now() - 86_400_000),
            });
            await tx
              .insert(schema.memberCustomValues)
              .values({ memberId: other.memberId, fieldId, value: 'nothing' });
            await link(tx, other.id, person.id, linkMeta());
            expect(await tx.select().from(schema.labelDuplicates)).toHaveLength(1);
            person.memberId = other.memberId;
          }
        }
        await storeEphemeralReferences(tx, f.other, f.values);
        await tx
          .update(schema.ephemeralRefs)
          .set({ expiresAt: new Date(0) })
          .where(eq(schema.ephemeralRefs.serverId, f.other.id));
        await storeEphemeralReferences(tx, f.server, [
          { kind: 'email', value: 'bystander@example.test' },
        ]);
        return person.memberId;
      });
      await t.db.redactor(f.ws, async (tx) => {
        const rows =
          source === 'profile'
            ? await tx.select().from(schema.memberProfiles)
            : await tx.select().from(schema.memberCustomValues);
        expect(rows).toHaveLength(1);
        expect(rows[0]?.memberId).toBe(member);
      });
      await redactMember(t.db, f.ws, {
        memberId: member,
        reason: 'Stored contact erasure',
        actor: userActor,
      });
      await t.db.tenant(f.ws, async (tx) => {
        const rows = await tx.select().from(schema.ephemeralRefs);
        expect(rows).toHaveLength(1);
        const [row] = rows;
        if (!row) throw new Error('Missing bystander reference');
        expect(await ephemeralValue(tx, row)).toBe('bystander@example.test');
      });
      expect(
        await t.db.tenant(untouched.ws, (tx) => tx.select().from(schema.ephemeralRefs)),
      ).toHaveLength(2);
    },
  );
  it('erases source-twin observations without erasing an unrelated holder profile', async () => {
    const f = await fixture();
    const member = await t.db.tenant(f.ws, async (tx) => {
      const person = await seedIdentity(tx, await seedConnection(tx), {
        externalId: 'same-person',
      });
      const connection = await seedConnection(tx);
      const twin = await seedIdentity(tx, connection, { externalId: 'same-person' });
      await tx.insert(schema.identities).values({
        connectionId: connection,
        sourceKind: 'github',
        externalId: 'bystander',
        memberId: twin.memberId,
      });
      await tx.insert(schema.observations).values({
        identityId: twin.id,
        ingestRunId: await seedIngestRun(tx, connection),
        field: 'email',
        value: 'UNKNOWN@example.test',
        observedAt: new Date(),
      });
      await tx
        .insert(schema.memberProfiles)
        .values({ memberId: twin.memberId, attrs: { contact: '+44 20 1234 5678' } });
      const fieldId = randomUUID();
      await tx.insert(schema.customFields).values({ id: fieldId, key: 'contact', name: 'Contact' });
      await tx.insert(schema.memberCustomValues).values({
        memberId: twin.memberId,
        fieldId,
        value: 'attributed@example.test',
      });
      await storeEphemeralReferences(tx, f.server, [
        { kind: 'email', value: 'attributed+vendor@example.test' },
      ]);
      return person.memberId;
    });
    await redactMember(t.db, f.ws, {
      memberId: member,
      reason: 'Source twin erasure',
      actor: userActor,
    });
    expect(
      (await t.db.tenant(f.ws, (tx) => tx.select().from(schema.ephemeralRefs))).map(
        (row) => row.kind,
      ),
    ).toEqual(['phone']);
  });
  it('retires mailbox aliases, superseded overrides and email-shaped account identifiers', async () => {
    const f = await fixture();
    const member = await t.db.tenant(f.ws, async (tx) => {
      // The gateway first saw these addresses before the graph knew the member.
      await storeEphemeralReferences(tx, f.server, [
        { kind: 'email', value: 'contact+vendor@example.test' },
        { kind: 'email', value: 'fixture.person+old@googlemail.com' },
        { kind: 'email', value: 'legacy@example.test' },
      ]);
      const connection = await seedConnection(tx);
      const person = await seedIdentity(tx, connection, { externalId: 'legacy@example.test' });
      await tx.insert(schema.observations).values({
        identityId: person.id,
        ingestRunId: await seedIngestRun(tx, connection),
        field: 'email',
        value: 'contact@example.test',
        observedAt: new Date(),
      });
      await tx.insert(schema.profileOverrides).values({
        memberId: person.memberId,
        field: 'email',
        value: 'fixtureperson@gmail.com',
        actorType: 'user',
        removedAt: new Date(),
      });
      await tx.insert(schema.actJournal).values({
        runKey: randomUUID(),
        ordinal: 1,
        callKey: randomUUID(),
        serverId: f.server.id,
        tool: 'send',
        memberIds: [],
        result: { ok: true },
      });
      return person.memberId;
    });
    await redactMember(t.db, f.ws, { memberId: member, reason: 'Erase stored contact aliases' });
    await t.db.tenant(f.ws, async (tx) => {
      const remaining = await tx.select().from(schema.ephemeralRefs);
      const values = new Set<string>();
      for (const row of remaining) values.add(await ephemeralValue(tx, row));
      expect(values).toEqual(new Set(f.values.map(({ value }) => value)));
      expect((await tx.select().from(schema.actJournal))[0]?.result).toBeNull();
    });
  });
  it('clears journal results with unavailable contact evidence while retaining unrelated receipts', async () => {
    const f = await fixture();
    const call = randomUUID();
    const member = await t.db.tenant(f.ws, async (tx) => {
      const person = await seedIdentity(tx, await seedConnection(tx));
      const rows = await tx.select().from(schema.ephemeralRefs);
      const expired = rows.find(({ kind }) => kind === 'email');
      const unrelated = rows.find(({ kind }) => kind === 'phone');
      if (!expired || !unrelated) throw new Error('Expected both fixture contacts');
      await tx
        .update(schema.ephemeralRefs)
        .set({ expiresAt: new Date(0) })
        .where(eq(schema.ephemeralRefs.id, expired.id));
      const tokens = [[expired.token], [unrelated.token], [], null];
      for (const [ordinal, ephemeralTokens] of tokens.entries())
        await tx.insert(schema.actJournal).values({
          runKey: call,
          ordinal,
          callKey: randomUUID(),
          serverId: f.server.id,
          serverGeneration: 0,
          tool: 'list',
          memberIds: [],
          ephemeralTokens,
          result: { content: [] },
        });
      return person.memberId;
    });
    expect(await t.db.sweeper(sweepEphemeralReferences)).toBe(1);
    await redactMember(t.db, f.ws, { memberId: member, reason: 'Contact erasure' });
    const results = await t.db.tenant(f.ws, (tx) =>
      tx
        .select({ result: schema.actJournal.result })
        .from(schema.actJournal)
        .orderBy(schema.actJournal.ordinal),
    );
    expect(results.map((row) => row.result)).toEqual([
      null,
      { content: [] },
      { content: [] },
      null,
    ]);
  });

  it('refuses prior and unbound receipts after a retarget and preserves their consumed call keys', async () => {
    const f = await fixture();
    const runKey = randomUUID();
    const invoke = (server: typeof f.server, ordinal: number) =>
      gatewayCallTool(t.db, f.ws, server, 'send', {}, userActor, { runKey, ordinal });
    await t.db.tenant(f.ws, async (tx) => {
      for (const [ordinal, serverGeneration] of [f.server.tokenVersion, null].entries())
        await tx.insert(schema.actJournal).values({
          runKey,
          ordinal,
          callKey: actCallKey(runKey, ordinal, f.server.id, 'send', {}),
          serverId: f.server.id,
          serverGeneration,
          tool: 'send',
          memberIds: [],
          ephemeralTokens: [],
          result: { content: [{ type: 'text', text: 'cached' }] },
        });
    });
    expect(await invoke(f.server, 0)).toMatchObject({ content: [{ text: 'cached' }] });
    await expect(invoke(f.server, 1)).rejects.toThrow('cannot be replayed');
    const current = await t.db.tenant(f.ws, async (tx) => {
      await updateGatewayServer(
        tx,
        { id: f.server.id, url: 'https://replacement.example/mcp' },
        userActor,
      );
      return gatewayServerRow(tx, f.server.id);
    });
    await expect(invoke(current, 0)).rejects.toThrow('cannot be replayed');
    expect(await t.db.tenant(f.ws, (tx) => tx.select().from(schema.actJournal))).toHaveLength(2);
    expect(await t.db.sweeper(sweepEphemeralReferences)).toBe(f.tokens.size);
  });
  it('returns a completed call without sizing a changed profile for a second delivery', async () => {
    const f = await fixture();
    const runKey = randomUUID();
    const args = await t.db.tenant(f.ws, async (tx) => {
      const person = await seedIdentity(tx, await seedConnection(tx));
      const args = { to: `{{datum:${person.memberId}.email}}` };
      await tx.insert(schema.actJournal).values({
        runKey,
        ordinal: 0,
        callKey: actCallKey(runKey, 0, f.server.id, 'send', args),
        serverId: f.server.id,
        serverGeneration: f.server.tokenVersion,
        tool: 'send',
        memberIds: [person.memberId],
        result: { content: [{ type: 'text', text: 'already sent' }] },
      });
      await tx.insert(schema.observations).values({
        identityId: person.id,
        ingestRunId: await seedIngestRun(tx, person.connectionId),
        field: 'email',
        value: 'x'.repeat(1024 * 1024),
        observedAt: new Date(),
      });
      return args;
    });
    expect(
      await gatewayCallTool(t.db, f.ws, f.server, 'send', args, userActor, { runKey, ordinal: 0 }),
    ).toMatchObject({ content: [{ text: 'already sent' }] });
  });
  it('grants the sweeper expiry-only visibility and refuses app deletion', async () => {
    const f = await fixture();
    expect(await t.db.sweeper(sweepEphemeralReferences)).toBe(0);
    await expect(t.db.tenant(f.ws, (tx) => tx.delete(schema.ephemeralRefs))).rejects.toMatchObject({
      cause: { code: '42501', message: expect.stringMatching(/permission denied/) },
    });
    await expect(
      t.db.sweeper((tx) => tx.execute(sql`select value_enc from ephemeral_refs`)),
    ).rejects.toMatchObject({
      cause: { code: '42501', message: expect.stringMatching(/permission denied/) },
    });
    const otherWs = await seedWorkspace(t.system);
    expect(await t.db.tenant(otherWs, (tx) => tx.select().from(schema.ephemeralRefs))).toEqual([]);
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.ephemeralRefs)
        .set({ expiresAt: new Date(0) })
        .where(eq(schema.ephemeralRefs.kind, 'phone')),
    );
    expect(await t.db.sweeper(sweepEphemeralReferences)).toBe(1);
    expect(
      (await t.db.tenant(f.ws, (tx) => tx.select().from(schema.ephemeralRefs))).map((r) => r.kind),
    ).toEqual(['email']);
  });
  it('rechecks policy before replaying a journal entry that appeared after the initial lookup', async () => {
    const f = await fixture();
    const server = await t.db.tenant(f.ws, (tx) => gatewayServerRow(tx, f.server.id));
    const runKey = randomUUID();
    let checks = 0;
    await expect(
      gatewayCallTool(t.db, f.ws, server, 'send', {}, userActor, {
        runKey,
        ordinal: 1,
        beforeResolve: async () => {
          if (++checks !== 1) return;
          await t.db.tenant(f.ws, async (tx) => {
            await tx
              .update(schema.gatewayServers)
              .set({ policy: { ...server.policy, tools: [] } })
              .where(eq(schema.gatewayServers.id, server.id));
            await tx.insert(schema.actJournal).values({
              runKey,
              ordinal: 1,
              callKey: actCallKey(runKey, 1, server.id, 'send', {}),
              serverId: server.id,
              tool: 'send',
              memberIds: [],
              result: { content: [{ type: 'text', text: 'cached' }] },
            });
          });
        },
      }),
    ).rejects.toThrow('configuration changed');
  });
});
