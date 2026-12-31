/**
 * Tracked links in a random-order world (ADR 0046): links to an event and to a
 * form, tokens mailed to everybody, clicks through them, sign-ups that a click
 * or a label explains, and the rules for who is credited.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { TenantDb, TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import type { TestDatabase } from '../../db/test/harness.js';
import { rebuildAttribution, sweepAttributionPage } from '../src/attribution.js';
import * as E from '../src/index.js';
import {
  clearLinkClickSuspect,
  recipientTokenHash,
  recordLinkClick,
} from '../src/link-redirect.js';
import {
  createTrackedLink,
  type LinkRuntime,
  linkRuntime,
  mintLinkRecipients,
  updateTrackedLink,
} from '../src/links.js';

const by = { type: 'user' as const, id: 'tester' };
const MAILING = 'Mailing';
const LINKS_ON = {
  OCMGR_LINKS: 'on',
  OCMGR_LINK_POOL_HOSTS: 'goto.example',
  OCMGR_PUBLIC_URL: 'https://datum.example',
};

export interface Signup {
  type: string;
  occurredAt: string;
  threadRef?: string;
  attribution?: Record<string, unknown>;
}

export class LinkDesk {
  private readonly runtime: LinkRuntime;
  private readonly links: string[] = [];
  /** An event on each source, by its connection. */
  private readonly events = new Map<string, { id: string; threadRef: string }>();
  /** Mailed links nobody else can know: the link and the token in its URL. */
  private readonly mailed: { link: string; token: string }[] = [];
  /** What each click left in the address of the page it led to. */
  private readonly clicked: string[] = [];
  private readonly bound = new Set<string>();
  private serial = 0;

  constructor(
    private readonly db: TenantDb,
    private readonly superuser: TestDatabase['superuser'],
    private readonly ws: string,
    private readonly tag: string,
    private readonly random: () => number,
  ) {
    const runtime = linkRuntime(db, LINKS_ON);
    // Room for a first mailing and about one more: mints then share what is left.
    this.runtime = { ...runtime, settings: { ...runtime.settings, dailyMintCap: 40 } };
  }

  private tenant<T>(fn: (tx: TenantTx) => Promise<T>): Promise<T> {
    return this.db.tenant(this.ws, fn);
  }
  private pick<T>(from: readonly T[]): T {
    return from[Math.floor(this.random() * from.length)] as T;
  }
  private async rows<T extends object>(text: string, ...values: unknown[]): Promise<T[]> {
    return (await this.superuser.query<T>(text, [this.ws, ...values])).rows;
  }

  async open(connections: readonly string[]): Promise<void> {
    await this.tenant(async (tx) => {
      for (const connection of new Set(connections)) {
        const external = `${this.tag}-${this.events.size}`;
        const { rows } = await tx.execute<{ id: string }>(sql`insert into community_events
          (connection_id, external_id, thread_ref, title, starts_at, venue, status)
          values (${connection}::uuid, ${external}, ${`event:${external}`}, 'Meetup',
            now() + interval '14 days', 'in_person', 'scheduled') returning id`);
        this.events.set(connection, {
          id: rows[0]?.id as string,
          threadRef: `event:${external}`,
        });
      }
      await E.createSegment(tx, { name: MAILING } as never);
    });
    const make = async (more: object) => {
      const { id } = await createTrackedLink(
        this.db,
        this.ws,
        { target_url: 'https://forms.example/join', channel: 'newsletter', ...more } as never,
        by,
        this.runtime,
      );
      this.links.push(id);
    };
    const event_id = this.pick([...this.events.values()]).id;
    this.bound.add(event_id);
    await make({ event_id });
    await make({ campaign: 'spring' });
    // No slug in this one: only its whole set of labels names it.
    await make({ campaign: 'spring', utm_content: 'banner' });
    for (const link of this.links) await this.mail(link);
  }

  /** Everybody who is here goes on the list, and gets a link of their own. */
  private async mail(link: string): Promise<void> {
    await this.tenant(async (tx) => {
      const { rows } = await tx.execute<{ id: string }>(
        sql`select id from members m where status = 'active' and not exists (
          select 1 from audit_events a where a.action = 'member.redacted'
            and a.subjects->>'memberId' = m.id::text) order by id`,
      );
      if (rows.length)
        await E.addToSegment(tx, {
          segment: MAILING,
          memberIds: rows.map((row) => row.id),
          actor: by,
        });
    });
    const { csv } = await mintLinkRecipients(
      this.db,
      this.ws,
      { id: link, segment: MAILING },
      by,
      this.runtime,
    );
    for (const line of (csv ?? '').split('\n').slice(1)) {
      const token = /\/([\w-]{22})"?$/.exec(line.trim())?.[1];
      if (token) this.mailed.push({ link, token });
    }
  }

  click(): { name: string; run: () => Promise<unknown> } {
    const mailed = this.mailed.length > 0 && this.random() < 0.85;
    // A few people's links go round: one of them is opened again and again.
    const from = this.random() < 0.5 ? this.mailed.slice(0, 2) : this.mailed;
    const { link, token } = mailed ? this.pick(from) : { link: this.pick(this.links), token: null };
    const network = `network-${Math.floor(this.random() * 4)}`;
    const clickToken = this.random() < 0.7 ? randomBytes(12).toString('base64url') : null;
    return {
      name: `click ${this.links.indexOf(link)} ${token === null ? 'by nobody' : `with ${token.slice(0, 4)}`} on ${network}`,
      run: async () => {
        await this.tenant((tx) =>
          recordLinkClick(tx, {
            linkId: link,
            via: 'link',
            tokenHash: token === null ? null : recipientTokenHash(token),
            clickToken,
            referrerHost: null,
            uaClass: 'browser',
            visitorDayHash: createHash('sha256').update(network).digest('hex'),
            networkDayHash: createHash('sha256').update(network).digest('hex'),
          }),
        );
        if (clickToken) this.clicked.push(clickToken);
      },
    };
  }

  /** Whether a link leads, or led, to the event on this source. */
  leadsTo(connection: string): boolean {
    return this.bound.has(this.events.get(connection)?.id ?? '');
  }

  /** The accounts of everybody who opened a link of their own. */
  async clickers(): Promise<string[]> {
    const rows = await this.rows<{ external_id: string }>(
      `select distinct i.external_id from identities i where i.workspace_id = $1 and i.member_id in (
         select o.member_id from link_clicks c join identities o on o.id = c.identity_id) order by 1`,
    );
    return rows.map((row) => row.external_id);
  }

  /** Somebody signs up on a source: with what the page's address said, or nothing. */
  async signup(connection: string): Promise<Signup> {
    const event = this.random() < 0.6 ? this.events.get(connection) : undefined;
    // Before anything that starts with it, which a sign-up cannot have seen.
    const occurredAt = new Date().toISOString();
    const reported: Record<string, unknown> = {};
    if (this.random() < 0.3) {
      const link = this.pick(this.links);
      const [row] = await this.rows<Record<string, string | null>>(
        `select utm_source, utm_medium, utm_campaign, utm_content, utm_term
         from tracked_links where workspace_id = $1 and id = $2`,
        link,
      );
      for (const [name, field] of [
        ['utm_source', 'utmSource'],
        ['utm_medium', 'utmMedium'],
        ['utm_campaign', 'utmCampaign'],
        ['utm_content', 'utmContent'],
        ['utm_term', 'utmTerm'],
      ] as const)
        if (row?.[name]) reported[field] = row[name];
    }
    if (this.clicked.length && this.random() < 0.3) reported.clickToken = this.pick(this.clicked);
    return {
      type: event ? 'event_registered' : 'form_submitted',
      occurredAt,
      ...(event ? { threadRef: event.threadRef } : {}),
      ...(Object.keys(reported).length ? { attribution: { version: 1, ...reported } } : {}),
    };
  }

  /** Somebody works on the links: another label, another event, or another mailing. */
  desk(): { name: string; run: () => Promise<unknown> } {
    const link = this.pick(this.links);
    const n = this.links.indexOf(link);
    if (this.random() < 0.35) return { name: `link ${n} mailed again`, run: () => this.mail(link) };
    const change = this.pick([
      { campaign: `season-${this.serial++}` },
      { event_id: this.pick([...this.bound]) },
      { event_id: this.pick([...this.events.values()]).id },
      { event_id: null },
    ]);
    const dryRun = this.random() < 0.25;
    if (change.event_id && !dryRun) this.bound.add(change.event_id);
    return {
      name: `link ${n} ${dryRun ? 'previewed with' : 'set to'} ${JSON.stringify(change)}`,
      run: () =>
        updateTrackedLink(this.db, this.ws, { id: link, ...change }, by, this.runtime, { dryRun }),
    };
  }

  /** An owner says that a link opened in many places was still one person. */
  async trust(): Promise<{ name: string; run: () => Promise<unknown> } | undefined> {
    const marked = await this.rows<{ id: string; link_id: string }>(
      `select id, link_id from link_clicks where workspace_id = $1 and suspect is not null
       order by clicked_at, id`,
    );
    if (marked.length === 0) {
      // Nobody's is: one is opened in three places first.
      const one = this.mailed[0];
      if (one === undefined) return undefined;
      return {
        name: 'trust after three networks',
        run: async () => {
          for (let n = 0; n < 3; n++)
            await this.tenant((tx) =>
              recordLinkClick(tx, {
                linkId: one.link,
                via: 'link',
                tokenHash: recipientTokenHash(one.token),
                clickToken: null,
                referrerHost: null,
                uaClass: 'browser',
                visitorDayHash: null,
                networkDayHash: createHash('sha256').update(`far-${n}`).digest('hex'),
              }),
            );
          const [click] = await this.rows<{ id: string; link_id: string }>(
            `select id, link_id from link_clicks where workspace_id = $1 and suspect is not null
             order by clicked_at desc limit 1`,
          );
          if (click) await this.clear(click);
        },
      };
    }
    const click = this.pick(marked);
    return { name: 'trust a shared link', run: () => this.clear(click) };
  }

  private clear(click: { id: string; link_id: string }) {
    return clearLinkClickSuspect(
      this.db,
      this.ws,
      { id: click.link_id, click_id: click.id, reason: 'one person' },
      by,
      this.runtime,
    );
  }

  async sweep(): Promise<void> {
    const now = new Date();
    for (let after: { createdAt: string; id: string } | undefined; ; ) {
      const { next } = await this.tenant((tx) => sweepAttributionPage(tx, now, after));
      if (next === null) return;
      after = next;
    }
  }

  rebuild(): Promise<unknown> {
    return rebuildAttribution(this.db, this.ws, {}, this.runtime.settings);
  }

  /**
   * Weeks go by: the sweep looks for new sign-ups only in the last seven days,
   * so whatever changes an older one's answer has to settle it there and then.
   */
  async age(): Promise<void> {
    const client = await this.superuser.connect();
    try {
      await client.query('begin');
      await client.query('set local session_replication_role = replica');
      for (const table of ['activity_events', 'activity_attributions'])
        await client.query(
          `update ${table} set created_at = created_at - interval '30 days'
           where workspace_id = $1 and created_at > now() - interval '20 days'`,
          [this.ws],
        );
      await client.query('commit');
    } finally {
      client.release();
    }
  }

  /** AT-1 to AT-3. */
  async check(bad: (rule: string, detail: unknown) => void): Promise<void> {
    const answers = () =>
      this.rows<{ activity: string }>(
        `select activity_event_id as activity, link_id, click_id, basis
         from conversion_attributions where workspace_id = $1 order by 1`,
      );
    for (const row of await this.rows(
      `select 'token' as what, r.id from link_recipients r join identities i on i.id = r.identity_id
         join audit_events a on a.action = 'member.redacted' and a.subjects->'identityIds' ? i.id::text
         where r.workspace_id = $1
       union all select 'click', c.id from link_clicks c join identities i on i.id = c.identity_id
         join audit_events a on a.action = 'member.redacted' and a.subjects->'identityIds' ? i.id::text
         where c.workspace_id = $1
       union all select 'answer', ca.activity_event_id from conversion_attributions ca
         join link_clicks c on c.id = ca.click_id
         where ca.workspace_id = $1 and c.redacted_at is not null`,
    ))
      bad('AT-2 an erased person is still on a tracked link', row);
    const [minted] = await this.rows<{ n: number }>(
      'select count(*)::int as n from link_recipients where workspace_id = $1',
    );
    if ((minted?.n ?? 0) > this.runtime.settings.dailyMintCap)
      bad('AT-3 more links were mailed than a day allows', minted);
    const stored = await answers();
    await this.rebuild();
    const rebuilt = await answers();
    const differ = (a: object[], b: object[]) =>
      a.filter((x) => !b.some((y) => JSON.stringify(x) === JSON.stringify(y)));
    const wrong = [...differ(stored, rebuilt), ...differ(rebuilt, stored)];
    if (wrong.length)
      bad('AT-1 the credit for a sign-up differs from a rebuild', {
        stored: differ(stored, rebuilt),
        rebuilt: differ(rebuilt, stored),
        signups: await this.rows(
          `select a.id, a.type, a.occurred_at, i.external_id, i.member_id, aa.utm_content,
             aa.utm_campaign, aa.click_token
           from activity_events a join identities i on i.id = a.identity_id
           left join activity_attributions aa on aa.activity_event_id = a.id
           where a.workspace_id = $1 and a.id = any($2::uuid[])`,
          (wrong as { activity: string }[]).map((row) => row.activity),
        ),
      });
  }

  /** How many sign-ups have an answer, so that a search that credits nobody shows. */
  async credited(): Promise<Record<string, number>> {
    const rows = await this.rows<{ basis: string; n: number }>(
      `select basis, count(*)::int as n from conversion_attributions
       where workspace_id = $1 group by basis`,
    );
    return Object.fromEntries(rows.map((row) => [row.basis, row.n]));
  }
}
