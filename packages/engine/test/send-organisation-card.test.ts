/**
 * Sending one organisation's card by hand: the member card's
 * promises, one subject over. What is checked here is what an organisation
 * card could get wrong that a member card could not:
 *
 * 1. **Staff in the count or on the card** (ADR 0036). The headcount, the
 *    latest activity and the names are the community's, never the customer's
 *    own people, and a company only staff are in is not sent at all.
 * 2. **An address or message text on the card** (ADR 0007).
 * 3. **Markup a stranger wrote** reaching Slack unescaped.
 * 4. **Outreach**: a DM to anybody but the team.
 * 5. **A flood**: one card per organisation per minute, including two sends
 *    racing, and the minute given back when nothing was posted.
 */
import {
  MessageDeliveryError,
  type MessagePost,
  type MessagePoster,
  type MessagePostResult,
  type MessageRef,
} from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  loadOrganisationCard,
  OrganisationCardCooldownError,
  OrganisationNotFoundError,
  RequestRefusedError,
  RoutingDestinationNotTeamError,
  redactMember,
  sendOrganisationCard,
  setWorkspaceSettings,
  TEAM_TAG,
  tagMember,
} from '../src/index.js';

class RecordedSlack implements MessagePoster {
  readonly posts: MessagePost[] = [];
  readonly opens: string[] = [];
  private seq = 0;
  async openDirectMessage(userId: string): Promise<string> {
    this.opens.push(userId);
    return `D${userId.slice(1)}`;
  }
  async post(post: MessagePost): Promise<MessagePostResult> {
    this.posts.push(post);
    this.seq += 1;
    return { channelId: post.channelId, ts: `171000000.0000${this.seq}` };
  }
  async update(_ref: MessageRef, _post: MessagePost): Promise<void> {}
}

const recent = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000);

describe.skipIf(databaseUrl() === null)('send an organisation card', () => {
  let t: TestDatabase;
  let ws: string;
  let source: string;
  let slackConnection: string;
  let acme: string;
  let staffCo: string;
  let excluded: string;

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    source = await t.db.tenant(ws, (tx) => seedConnection(tx, 'github'));
    slackConnection = await t.db.tenant(ws, (tx) => seedConnection(tx, 'slack'));
    await t.db.tenant(ws, async (tx) => {
      const person = async (
        externalId: string,
        attrs: Record<string, string>,
        activity: { at: Date; title: string; ref: string }[],
        team = false,
      ) => {
        const [m] = await tx.insert(schema.members).values({}).returning();
        if (!m) throw new Error('no member');
        const [i] = await tx
          .insert(schema.identities)
          .values({ connectionId: source, sourceKind: 'github', externalId, memberId: m.id })
          .returning();
        if (!i) throw new Error('no identity');
        await tx.insert(schema.memberProfiles).values({ memberId: m.id, attrs, version: 1 });
        for (const [n, a] of activity.entries())
          await tx.insert(schema.activityEvents).values({
            connectionId: source,
            externalId: `${externalId}-${n}`,
            identityId: i.id,
            type: 'issue_opened',
            occurredAt: a.at,
            ref: a.ref,
            payload: { title: a.title, repo: 'acme/widgets', text: 'PRIVATE BODY' },
          });
        if (team) await tagMember(tx, { memberId: m.id, tag: TEAM_TAG });
        return m.id;
      };
      const ada = await person('ada', { name: 'Ada Lovelace', email: 'ada@acme.test' }, [
        { at: recent(3), title: '<!channel> & crash', ref: 'https://github.com/acme/widgets/1' },
        { at: recent(5), title: 'older', ref: 'https://github.com/acme/widgets/2' },
      ]);
      // An address as a name: left off, not masked, since a masked address
      // still names its domain. With a clean handle, the handle stands in.
      const eve = await person('eve', { name: 'eve@acme.test' }, [
        { at: recent(10), title: 'quiet one', ref: 'https://github.com/acme/widgets/3' },
      ]);
      const ivy = await person('ivy', { name: 'ivy@acme.test', handle: 'ivy-dev' }, [
        { at: recent(11), title: 'another', ref: 'https://github.com/acme/widgets/4' },
      ]);
      // Staff: more active and more recent than anybody, so a card that
      // counted them would show them.
      const bob = await person(
        'bob',
        { name: 'Bob Staff' },
        [1, 1, 1, 1].map((d, n) => ({
          at: recent(d),
          title: `staff work ${n}`,
          ref: `https://github.com/acme/widgets/s${n}`,
        })),
        true,
      );
      const org = async (key: string, name: string, members: string[], employees?: number) => {
        const [row] = await tx
          .insert(schema.organisations)
          .values({
            key,
            kind: 'email_domain',
            name,
            domain: key.slice('domain:'.length),
            memberCount: members.length,
            ...(employees !== undefined ? { employees } : {}),
          })
          .returning();
        if (!row) throw new Error('no organisation');
        for (const memberId of members)
          await tx
            .insert(schema.organisationMembers)
            .values({ organisationId: row.id, memberId, lastSeen: recent(1) });
        return row.id;
      };
      acme = await org('domain:acme.test', 'Acme <Corp>', [ada, eve, ivy, bob], 1200);
      staffCo = await org('domain:staff.test', 'StaffCo', [bob]);
      excluded = await org('domain:hidden.test', 'Hidden', [ada]);
      await tx.insert(schema.organisationExclusions).values({
        key: 'domain:hidden.test',
        reason: 'test',
        excludedByType: 'user',
      });
      // A Slack account for a teammate and for a community member.
      for (const [userId, team] of [
        ['U0TEAM', true],
        ['U0CARL', false],
      ] as const) {
        const [m] = await tx.insert(schema.members).values({}).returning();
        if (!m) throw new Error('no member');
        await tx.insert(schema.identities).values({
          connectionId: slackConnection,
          sourceKind: 'slack',
          externalId: userId,
          memberId: m.id,
        });
        if (team) await tagMember(tx, { memberId: m.id, tag: TEAM_TAG });
      }
    });
  });
  afterAll(async () => {
    await t?.close();
  });

  const wire = (slack: RecordedSlack, at?: Date) => ({
    run: <T>(fn: Parameters<typeof t.db.tenant<T>>[1]): Promise<T> => t.db.tenant(ws, fn),
    actor: { type: 'user' as const, id: 'ada@acme.io' },
    publicUrl: 'https://ocmgr.example',
    posterFor: async () => ({ poster: slack as MessagePoster }),
    ...(at !== undefined ? { now: () => at } : {}),
  });
  // Each test gets its own minute.
  let minute = 0;
  const later = () => new Date(Date.now() + ++minute * 120_000);

  it('previews without writes or cooldown, then sends the same escaped community card', async () => {
    const slack = new RecordedSlack();
    const runtime = wire(slack, later());
    const input = {
      organisation: 'domain:acme.test',
      connectionId: slackConnection,
      channelId: 'C0123',
      note: 'renewal <soon>',
    };
    const before = await runtime.run((tx) => tx.select().from(schema.auditEvents));
    const preview = await sendOrganisationCard({ ...input, dryRun: true }, runtime);
    expect(preview).toMatchObject({ dryRun: true, sent: false, wouldSend: true });
    expect(JSON.stringify(preview.preview)).toContain('3 people in the community');
    expect(slack.posts).toHaveLength(0);
    expect(slack.opens).toHaveLength(0);
    expect(await runtime.run((tx) => tx.select().from(schema.auditEvents))).toEqual(before);
    const result = await sendOrganisationCard(input, runtime);
    expect(slack.posts[0]?.blocks).toEqual(preview.preview?.blocks);
    expect(result).toMatchObject({ organisationId: acme, channelId: 'C0123', sent: true });
    expect(slack.posts).toHaveLength(1);
    const posted = JSON.stringify(slack.posts[0]);
    // The community, staff left out of the count, the latest and the names.
    expect(posted).toContain('3 people in the community');
    expect(posted).toContain('Ada Lovelace');
    expect(posted).not.toContain('Bob Staff');
    expect(posted).not.toContain('staff work');
    expect(posted).toContain('&lt;!channel&gt; &amp; crash');
    expect(posted).toContain('https://github.com/acme/widgets/1');
    // Escaped name and note, enrichment headcount, page link and footer.
    expect(posted).toContain('Acme &lt;Corp&gt;');
    expect(posted).toContain('1,200 employees, from enrichment');
    expect(posted).toContain('https://ocmgr.example/organisations/domain%3Aacme.test');
    expect(posted).toContain('renewal &lt;soon&gt; — sent by Datum');
    // Never an address a member typed or holds, never message text.
    expect(posted).toContain('ivy-dev');
    expect(posted).not.toContain('@acme.test');
    expect(posted).not.toContain('***');
    expect(posted).not.toContain('eve');
    expect(posted).not.toContain('PRIVATE BODY');
    expect(posted).not.toContain('<!channel>');

    const audits = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(
          and(
            eq(schema.auditEvents.action, 'routing.card_sent'),
            sql`${schema.auditEvents.subjects}->>'organisationId' = ${acme}`,
          ),
        ),
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]?.subjects).toMatchObject({
      channelId: 'C0123',
      connectionId: slackConnection,
    });
    expect(JSON.stringify(audits)).not.toContain('renewal');
  });

  it('holds one card per organisation per minute, also when two sends race', async () => {
    const slack = new RecordedSlack();
    const at = later();
    const results = await Promise.allSettled(
      [0, 1].map(() =>
        sendOrganisationCard(
          { organisation: acme, connectionId: slackConnection, channelId: 'C0123' },
          wire(slack, at),
        ),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const refused = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(refused.reason).toBeInstanceOf(OrganisationCardCooldownError);
    expect((refused.reason as Error).message).toMatch(
      /^A card about Acme <Corp> was sent less than a minute ago; send it again in \d+s\. Each card posts a real message, so the limit is one per organisation, whatever the destination\.$/,
    );
    expect(slack.posts).toHaveLength(1);
    // The key as well as the id names the same minute.
    await expect(
      sendOrganisationCard(
        { organisation: 'domain:acme.test', connectionId: slackConnection, channelId: 'C0123' },
        wire(slack, new Date(at.getTime() + 30_000)),
      ),
    ).rejects.toBeInstanceOf(OrganisationCardCooldownError);
  });

  it('gives the minute back when nothing was posted for a fixable reason', async () => {
    const at = later();
    const skipped = await sendOrganisationCard(
      { organisation: acme, connectionId: slackConnection, channelId: 'C0123' },
      { ...wire(new RecordedSlack(), at), posterFor: async () => ({ skip: 'no token' }) },
    );
    expect(skipped).toMatchObject({ sent: false, reason: 'no token' });
    const slack = new RecordedSlack();
    const sent = await sendOrganisationCard(
      { organisation: acme, connectionId: slackConnection, channelId: 'C0123' },
      wire(slack, new Date(at.getTime() + 1_000)),
    );
    expect(sent.sent).toBe(true);
  });

  it.each([false, true])('direct-messages the team only (dryRun=%s)', async (dryRun) => {
    const slack = new RecordedSlack();
    const sent = await sendOrganisationCard(
      { organisation: acme, connectionId: slackConnection, userId: 'U0TEAM' },
      wire(slack, later()),
    );
    expect(sent).toMatchObject({ sent: true, channelId: 'D0TEAM', userId: 'U0TEAM' });
    await expect(
      sendOrganisationCard(
        { organisation: acme, connectionId: slackConnection, userId: 'U0CARL', dryRun },
        wire(slack, later()),
      ),
    ).rejects.toBeInstanceOf(RoutingDestinationNotTeamError);
    // A person's id as the channel would skip the team gate, so it is refused.
    await expect(
      sendOrganisationCard(
        { organisation: acme, connectionId: slackConnection, channelId: 'U0CARL', dryRun },
        wire(slack, later()),
      ),
    ).rejects.toThrow(/person or a direct message/);
    expect(slack.posts).toHaveLength(1);
  });

  it('refuses a staff-only, an excluded, a dissolved and another workspace’s organisation', async () => {
    const slack = new RecordedSlack();
    const send = (organisation: string) =>
      sendOrganisationCard(
        { organisation, connectionId: slackConnection, channelId: 'C0123' },
        wire(slack, later()),
      );
    await expect(send(staffCo)).rejects.toBeInstanceOf(RequestRefusedError);
    await expect(send('domain:staff.test')).rejects.toThrow(/Only your own team/);
    await expect(send(excluded)).rejects.toThrow(/excluded/);
    // ADR 0047: the refusal names the caller's own reference, never the stored
    // name, which can be one person's (these messages reach agents too).
    await expect(send(excluded)).rejects.toMatchObject({
      message: expect.not.stringContaining('Hidden'),
    });
    await expect(send(staffCo)).rejects.toMatchObject({
      message: expect.not.stringContaining('StaffCo'),
    });
    await expect(send('domain:gone.test')).rejects.toBeInstanceOf(OrganisationNotFoundError);
    const other = await seedWorkspace(t.system);
    await expect(
      sendOrganisationCard(
        { organisation: acme, connectionId: slackConnection, channelId: 'C0123' },
        {
          ...wire(slack, later()),
          run: <T>(fn: Parameters<typeof t.db.tenant<T>>[1]): Promise<T> => t.db.tenant(other, fn),
        },
      ),
    ).rejects.toBeInstanceOf(OrganisationNotFoundError);
    expect(slack.posts).toHaveLength(0);
  });
});

/**
 * Who the card names, and who it must not: an erased member, a live member
 * whose only recent account is an erased twin, a teammate known by a team
 * domain rather than the tag, and anything older than the 90-day window. And
 * how the minute behaves when Slack fails or the process dies after posting.
 */
describe.skipIf(databaseUrl() === null)(
  'an organisation card: who it names, and its minute',
  () => {
    let t: TestDatabase;
    let ws: string;
    let source: string;
    let slackConnection: string;
    let wide: string;
    let old: string;

    beforeAll(async () => {
      t = await freshDatabase();
      ws = await seedWorkspace(t.system);
      source = await t.db.tenant(ws, (tx) => seedConnection(tx, 'github'));
      slackConnection = await t.db.tenant(ws, (tx) => seedConnection(tx, 'slack'));
      const people = await t.db.tenant(ws, async (tx) => {
        await setWorkspaceSettings(tx, { teamDomains: ['ourco.test'] });
        const runId = await seedIngestRun(tx, source);
        const person = async (externalId: string, name: string, at: Date, title: string) => {
          const [m] = await tx.insert(schema.members).values({}).returning();
          if (!m) throw new Error('no member');
          const [i] = await tx
            .insert(schema.identities)
            .values({ connectionId: source, sourceKind: 'github', externalId, memberId: m.id })
            .returning();
          if (!i) throw new Error('no identity');
          await tx
            .insert(schema.memberProfiles)
            .values({ memberId: m.id, attrs: { name }, version: 1 });
          await tx.insert(schema.activityEvents).values({
            connectionId: source,
            externalId: `${externalId}-1`,
            identityId: i.id,
            type: 'issue_opened',
            occurredAt: at,
            ref: `https://github.com/acme/widgets/${externalId}`,
            payload: { title },
          });
          return { memberId: m.id, identityId: i.id };
        };
        const ana = await person('ana', 'Ana Asks', recent(2), 'ana question');
        const zed = await person('zed', 'Zed Erased', recent(1), 'zed secret');
        const tess = await person('tess', 'Tess Twin', recent(0.5), 'twin title');
        const dom = await person('dom', 'Dom Domain', recent(0.2), 'dom work');
        const olga = await person('olga', 'Olga Old', recent(120), 'ancient');
        // Olga would outrank Ana and own the latest activity if future work counted.
        for (const days of [1, 2]) {
          await tx.insert(schema.activityEvents).values({
            connectionId: source,
            identityId: olga.identityId,
            externalId: `planned-${days}`,
            type: 'issue',
            occurredAt: recent(-days),
            payload: { title: 'Planned work' },
          });
        }
        // Dom is staff by a verified address on a team domain, not by the tag.
        await tx.insert(schema.observations).values({
          identityId: dom.identityId,
          ingestRunId: runId,
          field: 'email',
          value: 'dom@ourco.test',
          valueNorm: 'dom@ourco.test',
          verified: true,
          observedAt: recent(30),
        });
        // Tess's only account is an erased person's twin (ADR 0016): its
        // activity belongs to nobody the card may name.
        await tx.insert(schema.auditEvents).values({
          actorType: 'user',
          action: 'member.redacted',
          subjects: { memberId: crypto.randomUUID(), twinIdentityIds: [tess.identityId] },
        });
        const org = async (key: string, members: string[]) => {
          const [row] = await tx
            .insert(schema.organisations)
            .values({ key, kind: 'email_domain', name: key.slice(7), domain: key.slice(7) })
            .returning();
          if (!row) throw new Error('no organisation');
          for (const memberId of members)
            await tx
              .insert(schema.organisationMembers)
              .values({ organisationId: row.id, memberId });
          return row.id;
        };
        wide = await org(
          'domain:wide.test',
          [ana, zed, tess, dom].map((p) => p.memberId),
        );
        old = await org('domain:old.test', [olga.memberId, ana.memberId]);
        return { zed: zed.memberId };
      });
      await redactMember(t.db, ws, { memberId: people.zed, reason: 'erasure request' });
    });
    afterAll(async () => {
      await t?.close();
    });

    let minute = 0;
    const later = () => new Date(Date.now() + ++minute * 120_000);
    const wire = (poster: MessagePoster, at: Date) => ({
      run: <T>(fn: Parameters<typeof t.db.tenant<T>>[1]): Promise<T> => t.db.tenant(ws, fn),
      actor: { type: 'user' as const, id: 'sender' },
      posterFor: async () => ({ poster }),
      now: () => at,
    });
    const send = (organisation: string, poster: MessagePoster, at: Date) =>
      sendOrganisationCard(
        { organisation, connectionId: slackConnection, channelId: 'C0123' },
        wire(poster, at),
      );

    it('names nobody erased, no erased twin’s activity, and no teammate known by domain', async () => {
      const slack = new RecordedSlack();
      expect((await send(wide, slack, later())).sent).toBe(true);
      const posted = JSON.stringify(slack.posts[0]);
      expect(posted).toContain('Ana Asks');
      expect(posted).toContain('ana question');
      for (const absent of [
        'Zed Erased',
        'zed secret',
        'Tess Twin',
        'twin title',
        'Dom Domain',
        'dom work',
      ])
        expect(posted).not.toContain(absent);
    });

    it('uses the current contributor profile when finalising an organisation card', async () => {
      let changed = false;
      const rename = (from: string, to: string) =>
        t.db.tenant(ws, (tx) =>
          tx.execute(sql`update member_profiles set attrs = attrs || jsonb_build_object('name', ${to}::text)
          where attrs->>'name' = ${from}`),
        );
      try {
        const subject = await loadOrganisationCard(async (work) => {
          const result = await t.db.tenant(ws, work);
          if (!changed) {
            changed = true;
            await rename('Ana Asks', 'Ana Updated');
          }
          return result;
        }, wide);
        expect(subject.contributors).toContain('Ana Updated');
        expect(subject.contributors).not.toContain('Ana Asks');
      } finally {
        await rename('Ana Updated', 'Ana Asks');
      }
    });

    it('reads the latest activity and the most active people over 90 days only', async () => {
      const slack = new RecordedSlack();
      expect((await send(old, slack, later())).sent).toBe(true);
      const posted = JSON.stringify(slack.posts[0]);
      expect(posted).not.toContain('ancient');
      expect(posted).not.toContain('Planned work');
      expect(posted).not.toContain('Olga Old');
      // Ana's two-day-old question is inside the window.
      expect(posted).toContain('ana question');
    });

    it('keeps the minute after a retryable Slack failure, and gives it back after a fixable one', async () => {
      const failing = (retryable: boolean): MessagePoster => ({
        openDirectMessage: async () => 'D0',
        post: async () => {
          throw new MessageDeliveryError(
            retryable ? 'ratelimited' : 'channel_not_found',
            'Slack said no',
            retryable,
          );
        },
        update: async () => {},
      });
      const first = later();
      expect(await send(wide, failing(true), first)).toMatchObject({ sent: false });
      await expect(
        send(wide, new RecordedSlack(), new Date(first.getTime() + 1_000)),
      ).rejects.toBeInstanceOf(OrganisationCardCooldownError);

      const second = later();
      expect(await send(wide, failing(false), second)).toMatchObject({ sent: false });
      const slack = new RecordedSlack();
      expect((await send(wide, slack, new Date(second.getTime() + 1_000))).sent).toBe(true);
    });

    it('holds the minute when a send died after claiming it, with nothing after the claim', async () => {
      const at = later();
      // The claim a send writes under the lock before posting, and nothing after
      // it: the process died between Slack accepting the card and the record.
      await t.db.tenant(ws, (tx) =>
        tx.insert(schema.auditEvents).values({
          actorType: 'user',
          action: 'routing.organisation_card_claim',
          subjects: { organisationId: wide, claimId: crypto.randomUUID() },
          after: { status: 'claimed' },
          createdAt: at,
        }),
      );
      const slack = new RecordedSlack();
      await expect(send(wide, slack, new Date(at.getTime() + 5_000))).rejects.toBeInstanceOf(
        OrganisationCardCooldownError,
      );
      expect(slack.posts).toEqual([]);
    });

    it.each(['join', 'badge_granted'])('does not name somebody for %s alone', async (type) => {
      const subject = await t.db.tenant(ws, async (tx) => {
        await tx.execute(sql`insert into activity_events
            (connection_id, external_id, identity_id, type, occurred_at, payload)
          select ${source}::uuid, ${`olga-${type}`}, id, ${type}, ${recent(1).toISOString()}::timestamptz, '{}'::jsonb
          from identities where external_id = 'olga'`);
        return loadOrganisationCard((work) => work(tx), old);
      });
      expect(subject.contributors).toEqual(['Ana Asks']);
    });
  },
);
