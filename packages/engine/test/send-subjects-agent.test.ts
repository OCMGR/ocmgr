/**
 * The "send to an agent" family beyond one member: a member with
 * one of their activities, and an organisation, to a Claude routine or to the
 * caller's own `member.sent` / `organisation.sent` subscription.
 */
import { createApiKey, schema } from '@ocmgr/db';
import {
  createRoutine,
  DestinationConfigError,
  type EventsClient,
  mcpSentContext,
  type PublishInput,
  retryRoutine,
  setEventsIncludePersonalData,
} from '@ocmgr/events';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { sendMemberToAgent, sendOrganisationToAgent } from '../src/agent-send.js';
import {
  AgentSendCooldownError,
  MemberErasedError,
  OrganisationNotFoundError,
  RequestRefusedError,
} from '../src/errors.js';
import { TEAM_TAG, tagMember } from '../src/index.js';
import { redactMember } from '../src/redact.js';

const url = 'https://api.anthropic.com/v1/claude_code/routines/trig_SUBJECTS/fire';
const session = 'https://claude.ai/code/session_SUBJECTS';

describe.skipIf(databaseUrl() === null)('sending activities and organisations to agents', () => {
  let t: TestDatabase;
  let ws: string;
  let source: string;
  let mine: string;
  let theirs: string;
  let admin: string;
  let routine: string;
  let acme: string;
  let staffCo: string;
  let soloOrg: string;
  const run = <T>(fn: Parameters<TestDatabase['db']['tenant']>[1]) =>
    t.db.tenant(ws, fn) as Promise<T>;
  const fired: string[] = [];
  const transport: typeof fetch = async (_target, init) => {
    fired.push(JSON.parse(String(init?.body)).text);
    return Response.json({ claude_code_session_url: session });
  };
  const published: PublishInput[] = [];
  const client = {
    async publish(input: PublishInput) {
      published.push(input);
      return { destinationIds: input.destinationId ? [input.destinationId] : [], duplicate: false };
    },
  } as unknown as EventsClient;
  const eventsClient = () => client;
  const as = (key: string) => ({ type: 'api' as const, id: key });
  // Each send gets a minute of its own unless a test says otherwise.
  let minute = 0;
  const later = () => {
    const at = new Date(Date.now() + ++minute * 120_000);
    return () => at;
  };

  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${Buffer.alloc(32, 9).toString('base64')}`);
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    source = await t.db.tenant(ws, (tx) => seedConnection(tx, 'github'));
    const key = (name: string) =>
      t.db
        .tenant(ws, (tx) =>
          createApiKey(tx, { name, scopes: ['read'], createdBy: { type: 'system' } }),
        )
        .then((k) => k.id);
    mine = await key('mine');
    theirs = await key('theirs');
    admin = await key('admin');
    routine = (
      await t.db.tenant(ws, (tx) =>
        createRoutine(
          tx,
          {
            type: 'claude_routine',
            topics: [],
            config: { url, instructions: 'Look into it.' },
            credentials: { token: 'subjects-token' },
          },
          { type: 'user' },
        ),
      )
    ).destination.id;
    await t.db.tenant(ws, async (tx) => {
      for (const [id, principal, eventName] of [
        ['sub_member', `api:${mine}`, 'member.sent'],
        ['sub_org', `api:${mine}`, 'organisation.sent'],
        ['sub_org_theirs', `api:${theirs}`, 'organisation.sent'],
      ] as const)
        await tx.insert(schema.mcpSubscriptions).values({
          id,
          principal,
          eventName,
          arguments: {},
          callbackHash: 'test',
          expiresAt: new Date(Date.now() + 86_400_000 * 30),
        });
      const org = async (key: string, name: string, members: string[]) => {
        const [row] = await tx
          .insert(schema.organisations)
          .values({ key, kind: 'email_domain', name, domain: key.slice(7), memberCount: 1 })
          .returning();
        if (!row) throw new Error('no organisation');
        for (const memberId of members)
          await tx.insert(schema.organisationMembers).values({ organisationId: row.id, memberId });
        return row.id;
      };
      const person = (await seedIdentity(tx, source, { externalId: 'org-person' })).memberId;
      const staff = (await seedIdentity(tx, source, { externalId: 'org-staff' })).memberId;
      await tagMember(tx, { memberId: staff, tag: TEAM_TAG });
      const second = (await seedIdentity(tx, source, { externalId: 'org-second' })).memberId;
      const solo = (await seedIdentity(tx, source, { externalId: 'org-solo' })).memberId;
      acme = await org('domain:acme.test', 'Acme ada@acme.test', [person, second, staff]);
      // One person and one teammate: a vanity domain's name is a person's.
      soloOrg = await org('domain:ada-lovelace.test', 'Ada Lovelace', [solo, staff]);
      staffCo = await org('domain:staff.test', 'StaffCo', [staff]);
    });
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  /** A member with one activity of their own, and its id. */
  const memberWithActivity = async (externalId: string) =>
    t.db.tenant(ws, async (tx) => {
      const seeded = await seedIdentity(tx, source, { externalId });
      const [event] = await tx
        .insert(schema.activityEvents)
        .values({
          connectionId: source,
          externalId: `${externalId}-issue`,
          identityId: seeded.id,
          type: 'issue_opened',
          occurredAt: new Date(Date.now() - 86_400_000),
          ref: 'https://github.com/acme/widgets/issues/7',
          payload: { title: 'Crash\non start', repo: 'acme/widgets', text: 'PRIVATE BODY' },
        })
        .returning();
      if (!event) throw new Error('no activity');
      return { memberId: seeded.memberId, activityId: event.id };
    });

  it('tells a routine the activity’s kind, title and link, never its text', async () => {
    const { memberId, activityId } = await memberWithActivity('act-routine');
    fired.length = 0;
    const result = await sendMemberToAgent(
      { memberId, activityId, destinationId: routine, note: 'reply to this' },
      { run, actor: { type: 'user', id: 'u-1' }, fetch: transport, now: later() },
    );
    expect(result).toMatchObject({ memberId, activityId, sent: true, sessionUrl: session });
    const text = fired[0] ?? '';
    expect(text).toContain(`member_id: ${memberId}`);
    expect(text).toContain(`activity_id: ${activityId}`);
    expect(text).toContain('Activity: github issue_opened');
    // The title is filtered like a name: a line break cannot start a new line.
    expect(text).toContain('Title: Crash on start');
    expect(text).toContain('Link: https://github.com/acme/widgets/issues/7');
    expect(text).not.toContain('PRIVATE BODY');
    const [audit] = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(
          and(
            eq(schema.auditEvents.action, 'destination.member_sent'),
            sql`${schema.auditEvents.subjects}->>'memberId' = ${memberId}`,
          ),
        ),
    );
    expect(audit?.subjects).toMatchObject({ memberId, activityId, destinationId: routine });
    // The cooldown stays per member and agent, whichever activity is named.
    await expect(
      sendMemberToAgent(
        { memberId, destinationId: routine },
        { run, fetch: transport, now: () => new Date(Date.now() + minute * 120_000 + 1000) },
      ),
    ).rejects.toBeInstanceOf(AgentSendCooldownError);
  });

  it('refuses an activity that is not the member’s, and an erased member’s', async () => {
    const { activityId } = await memberWithActivity('act-other');
    const stranger = (await memberWithActivity('act-stranger')).memberId;
    fired.length = 0;
    await expect(
      sendMemberToAgent(
        { memberId: stranger, activityId, destinationId: routine },
        { run, fetch: transport, now: later() },
      ),
    ).rejects.toBeInstanceOf(RequestRefusedError);
    await expect(
      sendMemberToAgent(
        { memberId: stranger, activityId, destinationId: 'sub_member' },
        { run, actor: as(mine), eventsClient, now: later() },
      ),
    ).rejects.toThrow(/activity_id must belong to this member/);
    const erased = await memberWithActivity('act-erased');
    await redactMember(t.db, ws, { memberId: erased.memberId, reason: 'erasure request' });
    await expect(
      sendMemberToAgent(
        { memberId: erased.memberId, activityId: erased.activityId, destinationId: routine },
        { run, fetch: transport, now: later() },
      ),
    ).rejects.toBeInstanceOf(MemberErasedError);
    expect(fired).toEqual([]);
    const rows = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.routineDeliveries)
        .where(eq(schema.routineDeliveries.memberId, stranger)),
    );
    expect(rows).toEqual([]);
  });

  it('puts the activity in a member.sent event as a pointer and in its context', async () => {
    const { memberId, activityId } = await memberWithActivity('act-sub');
    published.length = 0;
    const result = await sendMemberToAgent(
      { memberId, activityId, destinationId: 'sub_member', note: 'look' },
      { run, actor: as(mine), eventsClient, publicUrl: 'https://ocmgr.example', now: later() },
    );
    expect(result).toMatchObject({ sent: true, activityId });
    const data = (published[0]?.data as { data: Record<string, unknown> } | undefined)?.data;
    expect(data).toMatchObject({ member_id: memberId, activity_id: activityId, has_note: true });
    expect(JSON.stringify(published[0])).not.toContain('Crash');
    const context = await t.db.tenant(ws, (tx) =>
      mcpSentContext(tx, result.eventId as string, { principal: `api:${mine}`, admin: false }),
    );
    expect(context).toMatchObject({ name: 'member.sent', memberId, activityId, note: 'look' });
  });

  it('sends an organisation to a routine with its name, and never retries it from the log', async () => {
    fired.length = 0;
    const result = await sendOrganisationToAgent(
      { organisation: 'domain:acme.test', destinationId: routine, note: 'renewal' },
      { run, actor: { type: 'user', id: 'u-1' }, fetch: transport, now: later() },
    );
    expect(result).toMatchObject({ organisationId: acme, sent: true, sessionUrl: session });
    const text = fired[0] ?? '';
    expect(text.split('\n')[0]).toBe('Look into it.');
    expect(text).toContain('A teammate sent you one organisation');
    expect(text).toContain('Their note: renewal');
    // The name is not personal data, but it still goes through the filter.
    expect(text).toContain('Organisation: Acme [address omitted] (acme.test)');
    expect(text).toContain(`organisation_id: ${acme}`);
    expect(text).toContain('get_organisation');
    const [row] = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.routineDeliveries)
        .where(eq(schema.routineDeliveries.id, result.attemptId as string)),
    );
    expect(row).toMatchObject({ organisationId: acme, memberId: null, status: 'success' });
    await expect(
      t.db.tenant(ws, (tx) => retryRoutine(tx, routine, row?.eventId as string, { type: 'user' })),
    ).rejects.toThrow(/organisation sent by hand/);
    const [audit] = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'destination.organisation_sent')),
    );
    expect(audit?.subjects).toMatchObject({ organisationId: acme, destinationId: routine });
    expect(JSON.stringify(audit)).not.toContain('renewal');
    await expect(
      sendOrganisationToAgent(
        { organisation: acme, destinationId: routine },
        { run, fetch: transport, now: () => new Date(Date.now() + minute * 120_000 + 1000) },
      ),
    ).rejects.toMatchObject({ subject: 'organisation' });
  });

  it('publishes a pointer-only organisation.sent and keeps the note for its owner and admins', async () => {
    published.length = 0;
    const before = await t.db.tenant(ws, (tx) => tx.select().from(schema.outboundEvents));
    const result = await sendOrganisationToAgent(
      { organisation: acme, destinationId: 'sub_org', note: 'write to ada@acme.test today' },
      { run, actor: as(mine), eventsClient, publicUrl: 'https://ocmgr.example', now: later() },
    );
    expect(result).toMatchObject({ organisationId: acme, destinationId: 'sub_org', sent: true });
    expect(published).toHaveLength(1);
    expect(published[0]?.topic).toBe('mcp.organisation.sent');
    expect(published[0]?.destinationId).toBe('sub_org');
    const data = (published[0]?.data as { data: Record<string, unknown> } | undefined)?.data;
    expect(Object.keys(data ?? {}).sort()).toEqual(
      ['actor', 'event_id', 'has_note', 'organisation_id', 'summary', 'url', 'workspace_id'].sort(),
    );
    expect(data).toMatchObject({
      organisation_id: acme,
      summary: 'organisation.sent',
      url: `https://ocmgr.example/organisations/${acme}`,
      has_note: true,
    });
    expect(JSON.stringify(published[0])).not.toContain('today');
    expect(JSON.stringify(published[0])).not.toContain('Acme');
    // No event-log row: nothing else can see it.
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.outboundEvents))).toHaveLength(
      before.length,
    );
    const read = (principal: string, isAdmin = false) =>
      t.db.tenant(ws, (tx) =>
        mcpSentContext(tx, result.eventId as string, { principal, admin: isAdmin }),
      );
    expect(await read(`api:${mine}`)).toMatchObject({
      name: 'organisation.sent',
      organisationId: acme,
      memberId: null,
      note: 'write to [address omitted] today',
    });
    expect(await read(`api:${admin}`, true)).toMatchObject({ organisationId: acme });
    expect(await read(`api:${theirs}`)).toBeUndefined();
    // Another workspace cannot read it at all.
    const other = await seedWorkspace(t.system);
    expect(
      await t.db.tenant(other, (tx) =>
        mcpSentContext(tx, result.eventId as string, { principal: `api:${mine}`, admin: true }),
      ),
    ).toBeUndefined();
  });

  it('publishes once when two organisation sends race', async () => {
    published.length = 0;
    const now = later();
    const results = await Promise.allSettled(
      [0, 1].map(() =>
        sendOrganisationToAgent(
          { organisation: acme, destinationId: 'sub_org' },
          { run, actor: as(mine), eventsClient, now },
        ),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(
      (results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason,
    ).toBeInstanceOf(AgentSendCooldownError);
    expect(published).toHaveLength(1);
  });

  it('reaches only your own organisation.sent subscriptions, and only organisations it may send', async () => {
    const send = (organisation: string, destinationId: string) =>
      sendOrganisationToAgent(
        { organisation, destinationId },
        { run, actor: as(mine), eventsClient, now: later() },
      ).catch((error: unknown) => error);
    expect(await send(acme, 'sub_member')).toBeInstanceOf(DestinationConfigError);
    expect(await send(acme, 'sub_org_theirs')).toMatchObject({ notFound: true });
    expect(await send(staffCo, 'sub_org')).toBeInstanceOf(RequestRefusedError);
    expect(await send(staffCo, routine)).toBeInstanceOf(RequestRefusedError);
    expect(await send('domain:gone.test', 'sub_org')).toBeInstanceOf(OrganisationNotFoundError);
    // A member.sent subscription takes members only, and the other way round.
    const { memberId } = await memberWithActivity('wrong-trigger');
    await expect(
      sendMemberToAgent(
        { memberId, destinationId: 'sub_org' },
        { run, actor: as(mine), eventsClient, now: later() },
      ),
    ).rejects.toBeInstanceOf(DestinationConfigError);
    // Another workspace cannot name this organisation.
    const other = await seedWorkspace(t.system);
    await expect(
      sendOrganisationToAgent(
        { organisation: acme, destinationId: 'sub_org' },
        {
          run: <T>(fn: Parameters<TestDatabase['db']['tenant']>[1]) =>
            t.db.tenant(other, fn) as Promise<T>,
          actor: as(mine),
          eventsClient,
        },
      ),
    ).rejects.toBeInstanceOf(OrganisationNotFoundError);
  });

  it('withholds a one-person organisation’s name from a routine unless personal data is on', async () => {
    published.length = 0;
    await sendOrganisationToAgent(
      { organisation: soloOrg, destinationId: 'sub_org' },
      { run, actor: as(mine), eventsClient, publicUrl: 'https://ocmgr.example', now: later() },
    );
    expect(published[0]?.data).toMatchObject({
      data: { url: `https://ocmgr.example/organisations/${soloOrg}` },
    });
    expect(JSON.stringify(published)).not.toContain('ada-lovelace');
    fired.length = 0;
    await sendOrganisationToAgent(
      { organisation: soloOrg, destinationId: routine },
      { run, fetch: transport, now: later() },
    );
    expect(fired[0]).toContain(`organisation_id: ${soloOrg}`);
    expect(fired[0]).not.toContain('Ada Lovelace');
    expect(fired[0]).not.toContain('ada-lovelace');
    expect(fired[0]).not.toContain('Organisation:');
    await t.db.tenant(ws, (tx) => setEventsIncludePersonalData(tx, true));
    try {
      await sendOrganisationToAgent(
        { organisation: soloOrg, destinationId: routine },
        { run, fetch: transport, now: later() },
      );
      expect(fired[1]).toContain('Organisation: Ada Lovelace (ada-lovelace.test)');
    } finally {
      await t.db.tenant(ws, (tx) => setEventsIncludePersonalData(tx, false));
    }
    // A company with two people in the community is named either way.
    await sendOrganisationToAgent(
      { organisation: acme, destinationId: routine },
      { run, fetch: transport, now: later() },
    );
    expect(fired[2]).toContain('Organisation: Acme [address omitted] (acme.test)');
  });

  it('follows merges for activity_id, and refuses an erased twin’s or a split-away activity', async () => {
    const holder = await memberWithActivity('act-holder');
    const merged = await memberWithActivity('act-merged-in');
    const twin = await memberWithActivity('act-twin');
    const away = await memberWithActivity('act-split-away');
    const other = await memberWithActivity('act-other-holder');
    await t.db.tenant(ws, async (tx) => {
      // A merge moves accounts onto the survivor: their activity is the holder's now.
      for (const memberId of [merged.memberId, twin.memberId])
        await tx
          .update(schema.identities)
          .set({ memberId: holder.memberId })
          .where(eq(schema.identities.memberId, memberId));
      // The twin's account is an erased person's twin (ADR 0016).
      const [twinIdentity] = await tx
        .select({ id: schema.activityEvents.identityId })
        .from(schema.activityEvents)
        .where(eq(schema.activityEvents.id, twin.activityId));
      await tx.insert(schema.auditEvents).values({
        actorType: 'user',
        action: 'member.redacted',
        subjects: { memberId: crypto.randomUUID(), twinIdentityIds: [twinIdentity?.id] },
      });
      // A split moves an account away from the holder.
      await tx
        .update(schema.identities)
        .set({ memberId: other.memberId })
        .where(eq(schema.identities.memberId, away.memberId));
    });
    fired.length = 0;
    await expect(
      sendMemberToAgent(
        { memberId: holder.memberId, activityId: merged.activityId, destinationId: routine },
        { run, fetch: transport, now: later() },
      ),
    ).resolves.toMatchObject({ sent: true, activityId: merged.activityId });
    for (const activityId of [twin.activityId, away.activityId])
      await expect(
        sendMemberToAgent(
          { memberId: holder.memberId, activityId, destinationId: routine },
          { run, fetch: transport, now: later() },
        ),
      ).rejects.toThrow(/activity_id must belong to this member/);
    expect(fired).toHaveLength(1);
  });

  it('erasing a member removes their sends and leaves organisation sends to the seven-day prune', async () => {
    const { memberId } = await memberWithActivity('erase-sends');
    const sent = await sendMemberToAgent(
      { memberId, destinationId: 'sub_member', note: 'about them' },
      { run, actor: as(mine), eventsClient, now: later() },
    );
    const orgSends = await t.db.tenant(ws, (tx) =>
      tx
        .select({ id: schema.agentMemberSends.id })
        .from(schema.agentMemberSends)
        .where(sql`${schema.agentMemberSends.organisationId} is not null`),
    );
    expect(orgSends.length).toBeGreaterThan(0);
    await redactMember(t.db, ws, { memberId, reason: 'erasure request' });
    const left = await t.db.tenant(ws, (tx) =>
      tx.select({ id: schema.agentMemberSends.id }).from(schema.agentMemberSends),
    );
    expect(left.map((r) => r.id)).not.toContain(sent.eventId);
    for (const row of orgSends) expect(left.map((r) => r.id)).toContain(row.id);
  });
});
