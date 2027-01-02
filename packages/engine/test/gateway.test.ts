import { createHash, randomBytes } from 'node:crypto';
import { heldGraphFence, schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  memberOf,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import {
  createGatewayServer,
  deleteGatewayServer,
  getGatewayServer,
  listGatewayServers,
  listResolutions,
  previewResolution,
  setGatewayPolicy,
  updateGatewayServer,
} from '../src/gateway.js';
import { gatewayEmailMembers, redactGatewayResult } from '../src/gateway-redact.js';
import {
  findReferences,
  parseGatewayPolicy,
  previewReferences,
  resolveReferences,
} from '../src/gateway-resolve.js';
import { mergeMembers, unmergeLink } from '../src/index.js';
import { redactMember } from '../src/redact.js';

const token = (id: string, field: string) => `{{datum:${id}.${field}}}`;
describe.skipIf(databaseUrl() === null)('gateway resolution and administration', () => {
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
    const seeded = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const person = await seedIdentity(tx, connection, { externalId: 'ada-account' });
      const run = await seedIngestRun(tx, connection);
      await tx.insert(schema.memberProfiles).values({
        memberId: person.memberId,
        attrs: { name: 'Ada   M Lovelace', company: 'Analytical Engines', title: 'Programmer' },
      });
      await tx.insert(schema.observations).values([
        {
          identityId: person.id,
          ingestRunId: run,
          field: 'email',
          value: 'unverified@example.com',
          verified: false,
          observedAt: new Date('2026-11-15'),
        },
        {
          identityId: person.id,
          ingestRunId: run,
          field: 'email',
          value: 'old@example.com',
          verified: true,
          observedAt: new Date('2026-11-01'),
        },
        {
          identityId: person.id,
          ingestRunId: run,
          field: 'email',
          value: 'z@example.com',
          verified: true,
          observedAt: new Date('2026-11-10'),
        },
        {
          identityId: person.id,
          ingestRunId: run,
          field: 'email',
          value: ' Ada@Example.com ',
          verified: true,
          observedAt: new Date('2026-11-10'),
        },
        {
          identityId: person.id,
          ingestRunId: run,
          field: 'handle',
          value: 'ada',
          observedAt: new Date('2026-11-10'),
        },
      ]);
      const fields = await tx
        .insert(schema.customFields)
        .values([
          { key: 'tier', name: 'Tier', agentVisible: true },
          { key: 'private', name: 'Private' },
        ])
        .returning();
      for (const field of fields)
        await tx
          .insert(schema.memberCustomValues)
          .values({ memberId: person.memberId, fieldId: field.id, value: 'Gold' });
      const server = await createGatewayServer(
        tx,
        {
          slug: 'vendor',
          display_name: 'Vendor',
          url: 'https://vendor.example/mcp',
          auth_mode: 'oauth2',
          credentials: { clientId: 'client', clientSecret: 'secret-value' },
        },
        userActor,
        'https://datum.example',
      );
      return { ...person, server };
    });
    return { ws, ...seeded };
  }
  it('refuses cumulative stored UTF-8 sizes before the graph fence', async () => {
    const { ws, memberId } = await fixture();
    await t.db.tenant(ws, async (tx) => {
      await tx
        .update(schema.memberProfiles)
        .set({ attrs: { name: 'é'.repeat(6000) } })
        .where(eq(schema.memberProfiles.memberId, memberId));
      const refs = findReferences(Array.from({ length: 100 }, () => token(memberId, 'name')));
      await expect(resolveReferences(tx, refs)).rejects.toMatchObject({ code: 'USAGE' });
      expect(await heldGraphFence(tx)).toBeUndefined();
    });
  });

  it('holds the selected piece connection stable through registration and retargeting', async () => {
    const ws = await seedWorkspace(t.system);
    const targets = await t.db.tenant(ws, async (tx) => {
      const first = await seedConnection(tx);
      const second = await seedConnection(tx);
      for (const id of [first, second])
        await tx
          .update(schema.connections)
          .set({
            config: { connector: 'piece:hubspot', enabled: true },
            status: 'active',
          })
          .where(eq(schema.connections.id, id));
      return { first, second };
    });
    const editable = (id: string) =>
      t.db.tenant(ws, (tx) =>
        tx
          .select({ id: schema.connections.id })
          .from(schema.connections)
          .where(eq(schema.connections.id, id))
          .for('no key update', { skipLocked: true }),
      );
    const gateway = await t.db.tenant(ws, async (tx) => {
      const result = await createGatewayServer(
        tx,
        {
          kind: 'piece',
          connection_id: targets.first,
          mapping: 'hubspot-contacts',
          slug: 'crm',
          display_name: 'CRM',
        },
        userActor,
      );
      expect(await editable(targets.first)).toHaveLength(0);
      expect(await editable(targets.second)).toHaveLength(1);
      return result;
    });
    await t.db.tenant(ws, async (tx) => {
      await updateGatewayServer(tx, { id: gateway.id, connection_id: targets.second }, userActor);
      expect(await editable(targets.second)).toHaveLength(0);
      expect(await editable(targets.first)).toHaveLength(1);
    });
  });

  it('resolves every field with deterministic email, name and custom visibility semantics', async () => {
    const s = await fixture();
    const fields = [
      'email',
      'email_sha256',
      'email_md5',
      'name',
      'first_name',
      'last_name',
      'company',
      'title',
      'handle.github',
      'external_id.github',
      'custom.tier',
    ];
    const result = await t.db.tenant(s.ws, (tx) =>
      resolveReferences(tx, findReferences(fields.map((field) => token(s.memberId, field)))),
    );
    expect([...result.replacements.values()]).toEqual([
      'Ada@Example.com',
      createHash('sha256').update('ada@example.com').digest('hex'),
      createHash('md5').update('ada@example.com').digest('hex'),
      'Ada   M Lovelace',
      'Ada',
      'Lovelace',
      'Analytical Engines',
      'Programmer',
      'ada',
      'ada-account',
      'Gold',
    ]);
    expect(result.members).toEqual([{ requested: s.memberId, resolved: s.memberId }]);
    expect(result.injected).toHaveLength(fields.length);
    for (const field of ['custom.private', 'custom.absent', 'handle.slack'])
      await expect(
        t.db.tenant(s.ws, (tx) => resolveReferences(tx, findReferences(token(s.memberId, field)))),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
    await t.db.tenant(s.ws, (tx) =>
      tx
        .update(schema.memberProfiles)
        .set({ attrs: { name: '\tAda \nLovelace\t' } })
        .where(eq(schema.memberProfiles.memberId, s.memberId)),
    );
    const split = await t.db.tenant(s.ws, (tx) =>
      resolveReferences(
        tx,
        findReferences([token(s.memberId, 'first_name'), token(s.memberId, 'last_name')]),
      ),
    );
    expect([...split.replacements.values()]).toEqual(['Ada', 'Lovelace']);
    await t.db.tenant(s.ws, (tx) =>
      tx
        .update(schema.memberProfiles)
        .set({ attrs: { name: '\t Ada \n' } })
        .where(eq(schema.memberProfiles.memberId, s.memberId)),
    );
    await expect(
      t.db.tenant(s.ws, (tx) =>
        resolveReferences(tx, findReferences(token(s.memberId, 'last_name'))),
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });
  it('honours explicit CRM clears in both resolution and its availability preview', async () => {
    const s = await fixture();
    const refs = findReferences(token(s.memberId, 'email'));
    await t.db.tenant(s.ws, async (tx) => {
      await tx
        .update(schema.connections)
        .set({ config: { crmClears: 'retract' } })
        .where(eq(schema.connections.id, s.connectionId));
      const clearedAt = new Date('2026-11-16');
      await tx.insert(schema.crmFieldStates).values({
        connectionId: s.connectionId,
        identityId: s.id,
        field: 'email',
        state: 'CLEARED',
        clearedAt,
        fetchedAt: clearedAt,
      });
      const preview = await previewReferences(
        tx,
        parseGatewayPolicy({ fields: ['email'], tools: ['send'] }),
        'send',
        refs,
      );
      expect(preview.would_call).toBe(false);
      expect(preview.references[0]?.available).toBe(false);
    });
    await expect(t.db.tenant(s.ws, (tx) => resolveReferences(tx, refs))).rejects.toThrow(
      'unavailable',
    );
  });
  it('redacts graph emails through a tenant-scoped batch and masks ambiguous identities', async () => {
    const a = await fixture(),
      b = await fixture();
    for (const person of [a, b])
      await t.db.tenant(person.ws, (tx) =>
        tx
          .insert(schema.identityKeys)
          .values({ identityId: person.id, kind: 'email', value: 'ada@example.com' }),
      );
    const render = (ws: string) =>
      redactGatewayResult(
        { content: [{ type: 'text', text: 'Ada@Example.com, stranger@example.net' }] },
        [],
        (keys) => t.db.tenant(ws, (tx) => gatewayEmailMembers(tx, keys)),
      );
    expect(JSON.stringify(await render(a.ws))).toContain(token(a.memberId, 'email'));
    expect(JSON.stringify(await render(b.ws))).toContain(token(b.memberId, 'email'));
    await t.db.tenant(a.ws, async (tx) => {
      const connection = await seedConnection(tx);
      const person = await seedIdentity(tx, connection, { externalId: 'ambiguous' });
      await tx
        .insert(schema.identityKeys)
        .values({ identityId: person.id, kind: 'email', value: 'ada@example.com' });
    });
    expect(JSON.stringify(await render(a.ws))).toContain('[email withheld]');
    expect(JSON.stringify(await render(a.ws))).not.toContain('{{datum:');
  });
  it('takes the most recently seen account, not an older account with a newer handle observation', async () => {
    const s = await fixture();
    await t.db.tenant(s.ws, async (tx) => {
      const newer = await seedIdentity(tx, s.connectionId, { externalId: 'new-account' });
      await tx
        .update(schema.identities)
        .set({ memberId: s.memberId, lastSeen: new Date('2026-11-17') })
        .where(eq(schema.identities.id, newer.id));
      const run = await seedIngestRun(tx, s.connectionId);
      await tx.insert(schema.observations).values({
        identityId: newer.id,
        ingestRunId: run,
        field: 'handle',
        value: 'new-handle',
        observedAt: new Date('2026-01-01'),
      });
      const result = await resolveReferences(
        tx,
        findReferences([
          token(s.memberId, 'handle.github'),
          token(s.memberId, 'external_id.github'),
        ]),
      );
      expect([...result.replacements.values()]).toEqual(['new-handle', 'new-account']);
    });
  });
  it('previews availability without values or audit and audits policy field lists only', async () => {
    const s = await fixture();
    await t.db.tenant(s.ws, async (tx) => {
      const before = await tx.select().from(schema.auditEvents);
      const args = {
        server: s.server.id,
        tool: 'send',
        arguments: { recipient: token(s.memberId, 'email') },
      };
      const denied = await previewResolution(tx, args);
      expect(denied).toMatchObject({
        would_call: false,
        references: [{ allowed: false, available: true }],
      });
      expect(await tx.select().from(schema.auditEvents)).toEqual(before);
      await setGatewayPolicy(tx, s.server.id, { fields: ['email'], tools: ['send'] }, userActor);
      const preview = await previewResolution(tx, args);
      expect(preview).toMatchObject({
        would_call: true,
        distinct_members: 1,
        references: [
          {
            field: 'email',
            allowed: true,
            available: true,
            memberRef: `{{datum:${s.memberId}}}`,
            memberLabel: `Member ${s.memberId.slice(0, 4)}`,
          },
        ],
      });
      expect(JSON.stringify(preview)).not.toMatch(/Ada|Example.com|secret-value/);
      const audits = await tx.select().from(schema.auditEvents);
      expect(audits.filter((a) => a.action === 'gateway_server.policy_updated')).toMatchObject([
        { before: { fields: [] }, after: { fields: ['email'] } },
      ]);
      expect(audits).toHaveLength(before.length + 1);
    });
  });
  it('follows merged references and refuses erased members', async () => {
    const s = await fixture();
    const merged = await t.db.tenant(s.ws, async (tx) => {
      const other = await seedIdentity(tx, s.connectionId);
      const result = await mergeMembers(tx, {
        memberId: s.memberId,
        otherMemberId: other.memberId,
        reason: 'gateway test',
      });
      const resolution = await resolveReferences(tx, findReferences(token(s.memberId, 'email')));
      expect(resolution.members).toEqual([{ requested: s.memberId, resolved: result.memberId }]);
      return result.memberId;
    });
    await redactMember(t.db, s.ws, { memberId: merged, reason: 'gateway erasure test' });
    await expect(
      t.db.tenant(s.ws, (tx) => resolveReferences(tx, findReferences(token(s.memberId, 'email')))),
    ).rejects.toMatchObject({ name: 'MemberErasedError' });
  });
  it('never returns credentials; clears authorization on replacement and ciphertext on deletion', async () => {
    const s = await fixture();
    await t.db.tenant(s.ws, async (tx) => {
      expect(JSON.stringify(await getGatewayServer(tx, s.server.id))).not.toMatch(
        /credentials|secret-value|clientId/,
      );
      expect((await listGatewayServers(tx, {})).servers).toHaveLength(1);
      await updateGatewayServer(
        tx,
        { id: s.server.id, url: 'https://other.example/mcp' },
        userActor,
      );
      const [row] = await tx.select().from(schema.gatewayServers);
      expect(row).toMatchObject({ credentialsEnc: null, tokenVersion: 1, status: 'pending' });
      await deleteGatewayServer(tx, s.server.id, userActor);
      expect((await listGatewayServers(tx, {})).servers).toEqual([]);
      await expect(getGatewayServer(tx, s.server.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
  });
  it.each([true, false])(
    'reads every id and the audit together across undo (references = %s)',
    async (references) => {
      const { ws, server } = await fixture();
      const { a, b } = await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx);
        return {
          a: await seedIdentity(tx, connection),
          b: await seedIdentity(tx, connection, { activity: 2 }),
        };
      });
      const record = (memberId: string, tool: string) =>
        t.db.tenant(ws, (tx) =>
          tx.insert(schema.auditEvents).values({
            actorType: userActor.type,
            actorId: userActor.id,
            action: 'member.fields_resolved',
            subjects: { serverId: server.id, memberIds: [memberId] },
            after: { members: [{ memberId, fields: ['email'] }], surface: 'mcp_gateway', tool },
          }),
        );
      const read = async (member: string) =>
        (
          await t.db.tenant(ws, async (tx) => {
            const select = vi.spyOn(tx, 'select');
            const execute = vi.spyOn(tx, 'execute');
            const result = await listResolutions(tx, { member }, userActor);
            expect(select).toHaveBeenCalledTimes(1);
            expect(execute).not.toHaveBeenCalled();
            select.mockRestore();
            execute.mockRestore();
            return result;
          })
        ).resolutions.map((r) => r.tool);
      await t.db.tenant(ws, async (tx) => {
        expect((await listResolutions(tx, { member: a.memberId })).resolutions).toEqual([]);
        await expect(
          listResolutions(tx, { member: '00000000-0000-4000-8000-000000000000' }),
        ).rejects.toMatchObject({ name: 'MemberNotFoundError' });
      });
      await record(a.memberId, 'own');
      await record(b.memberId, 'before');
      const merged = await t.db.tenant(ws, (tx) =>
        mergeMembers(tx, { memberId: b.memberId, otherMemberId: a.memberId, actor: userActor }),
      );
      expect(merged.memberId).toBe(b.memberId);
      await record(b.memberId, 'during');
      await t.db.tenant(ws, (tx) =>
        tx.insert(schema.auditEvents).values({
          actorType: userActor.type,
          actorId: userActor.id,
          action: 'member.fields_resolved',
          subjects: {
            serverId: server.id,
            memberIds: [b.memberId],
            requestedMemberIds: [a.memberId],
          },
          after: {
            members: [{ memberId: b.memberId, fields: ['email'] }],
            ...(references
              ? { references: [{ requested: a.memberId, resolved: b.memberId }] }
              : {}),
            surface: 'mcp_gateway',
            tool: 'redirected',
          },
        }),
      );
      for (const id of [a.memberId, b.memberId])
        expect(await read(id)).toEqual(['redirected', 'during', 'before', 'own']);
      // A concurrent read can see either side of the undo. Only the old
      // set of aliases combined with the new audit would show 'after'.
      const separate = async () => {
        const fresh = await t.db.tenant(ws, async (tx) => {
          await unmergeLink(tx, merged.linkId as string, {
            by: userActor,
            reason: 'two people',
            allowPinned: true,
          });
          return memberOf(tx, a.id);
        });
        await record(b.memberId, 'after');
        return fresh;
      };
      const [fresh, during] = await Promise.all([separate(), read(a.memberId)]);
      expect([['redirected', 'during', 'before', 'own'], ['own']]).toContainEqual(during);
      await record(fresh, 'back');
      expect(await read(b.memberId)).toEqual(['after', 'redirected', 'during', 'before']);
      for (const id of [a.memberId, fresh]) expect(await read(id)).toEqual(['back', 'own']);
    },
  );
  it('pages whole audit rows even if a stored reference disagrees with the resolved members', async () => {
    const { ws, server } = await fixture();
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const a = await seedIdentity(tx, connection);
      const b = await seedIdentity(tx, connection);
      const members = [
        { memberId: a.memberId, fields: ['name'] },
        { memberId: b.memberId, fields: ['email'] },
      ];
      for (const invalid of [false, true])
        await tx.insert(schema.auditEvents).values({
          actorType: userActor.type,
          actorId: userActor.id,
          action: 'member.fields_resolved',
          subjects: { serverId: server.id, memberIds: [a.memberId, b.memberId] },
          after: {
            members,
            tool: invalid ? 'new' : 'old',
            surface: 'mcp_gateway',
            references: [{ requested: a.memberId, resolved: invalid ? b.memberId : a.memberId }],
          },
          createdAt: new Date(invalid ? '2020-01-02' : '2020-01-01'),
        });
      const first = await listResolutions(tx, { member: a.memberId, limit: 1 }, userActor);
      expect(first.resolutions).toMatchObject([{ tool: 'new', members }]);
      expect(first.nextCursor).toBeTruthy();
      const second = await listResolutions(
        tx,
        { member: a.memberId, limit: 1, cursor: first.nextCursor ?? undefined },
        userActor,
      );
      expect(second.resolutions).toMatchObject([{ tool: 'old', members }]);
      expect(second.nextCursor).toBeNull();
    });
  });
  it('lists resolutions newest first and pages from the cursor row', async () => {
    const s = await fixture();
    await t.db.tenant(s.ws, async (tx) => {
      for (const [tool, minutes] of [
        ['oldest', 30],
        ['newest', 0],
        ['middle', 15],
      ] as const)
        await tx.insert(schema.auditEvents).values({
          action: 'member.fields_resolved',
          actorType: 'user',
          actorId: 'admin',
          subjects: { serverId: s.server.id, memberIds: [s.memberId] },
          after: {
            members: [{ memberId: s.memberId, fields: ['email'] }],
            tool,
            surface: 'mcp',
          },
          createdAt: new Date(Date.UTC(2020, 0, 1) - minutes * 60_000),
        });
      const first = await listResolutions(tx, { limit: 2 });
      expect(first.resolutions.map((r) => r.tool)).toEqual(['newest', 'middle']);
      expect(first.nextCursor).toBe(first.resolutions[1]?.id);
      const second = await listResolutions(tx, { limit: 2, cursor: first.nextCursor ?? undefined });
      expect(second.resolutions.map((r) => r.tool)).toEqual(['oldest']);
      expect(second.nextCursor).toBeNull();
      await expect(
        listResolutions(tx, { limit: 2, cursor: '00000000-0000-4000-8000-000000000000' }),
      ).rejects.toMatchObject({ code: 'USAGE' });
    });
  });
  it('reads only structured resolution metadata and filters by member, server and time', async () => {
    const s = await fixture();
    await t.db.tenant(s.ws, async (tx) => {
      await tx.insert(schema.auditEvents).values({
        action: 'member.fields_resolved',
        actorType: 'user',
        actorId: 'admin',
        subjects: { serverId: s.server.id, memberIds: [s.memberId] },
        after: {
          members: [{ memberId: s.memberId, fields: ['email'] }],
          tool: 'send',
          surface: 'mcp',
          unrelated: 'must-not-return',
        },
      });
      const result = await listResolutions(tx, {
        server: s.server.id,
        member: s.memberId,
        since: '2020-01-01T00:00:00Z',
      });
      expect(result.resolutions).toHaveLength(1);
      expect(result.resolutions[0]).toMatchObject({
        members: [{ memberId: s.memberId, fields: ['email'] }],
        server: s.server.id,
        tool: 'send',
        actor: { type: 'user', id: 'admin' },
        surface: 'mcp',
      });
      expect(JSON.stringify(result)).not.toContain('must-not-return');
      const last = result.resolutions[0]?.time;
      if (!last) throw new Error('missing resolution time');
      const past = last.replace(/\.(\d+)Z$/, (_, digits: string) => `.${digits.padEnd(6, '0')}1Z`);
      expect((await listResolutions(tx, { since: past })).resolutions).toEqual([]);
      expect((await listResolutions(tx, { since: '2099-01-01T00:00:00Z' })).resolutions).toEqual(
        [],
      );
    });
  });
  it('shows a viewer only their own resolutions', async () => {
    const s = await fixture();
    await t.db.tenant(s.ws, async (tx) => {
      for (const actorId of ['admin', 'viewer-a'])
        await tx.insert(schema.auditEvents).values({
          action: 'member.fields_resolved',
          actorType: 'user',
          actorId,
          subjects: { serverId: s.server.id, memberIds: [s.memberId] },
          after: {
            members: [{ memberId: s.memberId, fields: ['email'] }],
            tool: actorId,
            surface: 'mcp',
          },
        });
      expect((await listResolutions(tx, {})).resolutions).toHaveLength(2);
      const own = await listResolutions(tx, {}, { type: 'user', id: 'viewer-a' });
      expect(own.resolutions.map((r) => r.actor)).toEqual([{ type: 'user', id: 'viewer-a' }]);
      expect((await listResolutions(tx, {}, { type: 'user', id: 'viewer-b' })).resolutions).toEqual(
        [],
      );
      const theirs = (await listResolutions(tx, {})).resolutions.find((r) => r.tool === 'admin');
      await expect(
        listResolutions(tx, { cursor: theirs?.id }, { type: 'user', id: 'viewer-a' }),
      ).rejects.toMatchObject({ code: 'USAGE' });
    });
  });
});
