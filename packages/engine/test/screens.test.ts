/**
 * The four screens' backend, tested on its behavioural contracts.
 *
 * - **The Members activity page is four statements**, whatever the page size.
 *   Counting statements guards against six aggregates per row.
 * - **"Team" is two doors, and one of them needs a verified address.** An
 *   unverified `@acme.io` on a GitHub bio is a claim a stranger typed, and
 *   treating it as staff would quietly remove that person from every count.
 * - **An organisation is a derivation, not a record.** Freemail is not an
 *   employer, a member can be in two, and `employees` stays null until an
 *   enrichment provider says otherwise — never guessed from member count.
 * - **A provenance sentence is generated from `why`**, so it cannot say
 *   something the golden record does not.
 * - **`needsReply` is false when we cannot tell.** A connector that recorded no
 *   thread must not make every question look unanswered.
 */
import type { ObservationField } from '@ocmgr/core';
import { schema, withoutPlanRecoveryMarker } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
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
  classifyError,
  createTag,
  deleteTag,
  emailDomain,
  getOrganisation,
  getWorkspaceSettings,
  InvalidTeamDomainError,
  ingest,
  listActivity,
  listMemberReviewItems,
  listMembers,
  listOrganisations,
  memberProvenance,
  organisationNameFromDomain,
  provenanceSentence,
  rebuildOrganisations,
  recomputeProfiles,
  setWorkspaceSettings,
  tagMember,
  tagOrganisation,
  teamMemberIds,
  untagMember,
  updateTag,
} from '../src/index.js';

const T0 = '2026-09-01T00:00:00.000Z';

/**
 * Statements the engine issued, ignoring the transaction's own bookkeeping.
 *
 * The wrapping is on `pool.connect`, not on `pool.query`: drizzle checks a
 * client out and runs everything on *that*, so a counter on the pool's own
 * `query` would see nothing at all and read as a perfect score.
 */
function countingPool(pool: TestDatabase['pool']): {
  count(): number;
  probes(): string[];
  reset(): void;
} {
  // biome-ignore lint/suspicious/noExplicitAny: pg's overloads are not worth restating here.
  const anyPool = pool as any;
  if (anyPool.__counted === undefined) {
    anyPool.__statements = [] as string[];
    const connect = anyPool.connect.bind(pool);
    anyPool.connect = async (...args: unknown[]) => {
      const client = await connect(...args);
      if (client.__counted !== true) {
        client.__counted = true;
        const query = client.query.bind(client);
        // biome-ignore lint/suspicious/noExplicitAny: same.
        client.query = (...q: any[]) => {
          const text = withoutPlanRecoveryMarker(
            typeof q[0] === 'string' ? q[0] : (q[0]?.text ?? ''),
          );
          if (!/^\s*(begin|commit|rollback|set\b|select set_config)/i.test(text))
            anyPool.__statements.push(text);
          return query(...q);
        };
      }
      return client;
    };
    anyPool.__counted = true;
  }
  const statements = (): string[] => anyPool.__statements;
  /*
   * ADR 0039's estimate probes: a plan-only EXPLAIN, and the bounded witness
   * that checks a near-empty estimate (`… ) <label>`). They are what a page
   * pays to notice an unseen tenant, a fixed number per page rather than per
   * row, so they are counted apart from the statements that read the page.
   */
  const isProbe = (text: string) =>
    /^\s*explain\b/i.test(text) || /\)\s+[a-z][a-z0-9_]*_sample\s*$/i.test(text);
  return {
    count: () => statements().filter((text) => !isProbe(text)).length,
    probes: () => statements().filter(isProbe),
    reset: () => {
      anyPool.__statements = [];
    },
  };
}

describe.skipIf(databaseUrl() === null)('the four screens', () => {
  let t: TestDatabase;
  let ws: string;
  let github: string;
  let slack: string;

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      github = await seedConnection(tx, 'github');
      slack = await seedConnection(tx, 'slack');
      const ghRun = await seedIngestRun(tx, github);
      const slackRun = await seedIngestRun(tx, slack);

      const fragment = (
        connectionId: string,
        run: string,
        source: 'github' | 'slack',
        externalId: string,
        field: ObservationField,
        value: string,
        verified = false,
      ) => ({
        source,
        connectionId,
        externalId,
        field,
        value,
        observedAt: T0,
        verified,
        ingestRunId: run,
      });

      await ingest(tx, {
        connectionId: github,
        ingestRunId: ghRun,
        fragments: [
          // Priya: a verified work address, a name and a bio.
          fragment(github, ghRun, 'github', 'priya', 'name', 'Priya Raman'),
          fragment(github, ghRun, 'github', 'priya', 'email', 'priya@lattice.dev', true),
          fragment(github, ghRun, 'github', 'priya', 'location_city', 'Bengaluru'),
          // Sam works for us: a verified address on a team domain.
          fragment(github, ghRun, 'github', 'sam', 'name', 'Sam Okafor'),
          fragment(github, ghRun, 'github', 'sam', 'email', 'sam@ourcompany.io', true),
          // Dana only *claims* our domain, unverified, and is not staff.
          fragment(github, ghRun, 'github', 'dana', 'name', 'Dana Vance'),
          fragment(github, ghRun, 'github', 'dana', 'email', 'dana@ourcompany.io'),
          // Freemail is not an employer.
          fragment(github, ghRun, 'github', 'kit', 'name', 'Kit Lowe'),
          fragment(github, ghRun, 'github', 'kit', 'email', 'kit@gmail.com', true),
        ],
        activities: [],
      });
      await ingest(tx, {
        connectionId: slack,
        ingestRunId: slackRun,
        fragments: [
          // The same name from a second source, so survivorship has something
          // to agree with — and a conflicting city, so it has something to beat.
          fragment(slack, slackRun, 'slack', 'U1', 'name', 'Priya Raman'),
          fragment(slack, slackRun, 'slack', 'U1', 'location_city', 'Bangalore'),
        ],
        activities: [
          // A question nobody answered, and a question somebody did.
          {
            source: 'slack',
            connectionId: slack,
            externalId: 'msg:C1:100',
            identityExternalId: 'U1',
            type: 'message',
            occurredAt: '2026-08-01T09:00:00.000Z',
            ref: '#support',
            payload: { channel: 'C1' },
            ingestRunId: slackRun,
          },
          {
            source: 'slack',
            connectionId: slack,
            externalId: 'msg:C1:200',
            identityExternalId: 'U1',
            type: 'message',
            occurredAt: '2026-08-02T09:00:00.000Z',
            ref: '#support',
            payload: { channel: 'C1' },
            ingestRunId: slackRun,
          },
          {
            source: 'slack',
            connectionId: slack,
            externalId: 'msg:C1:201',
            identityExternalId: 'U1',
            type: 'message',
            occurredAt: '2026-08-02T10:00:00.000Z',
            ref: '#support',
            payload: { channel: 'C1', thread_ts: '200' },
            ingestRunId: slackRun,
          },
          // A reaction: not something the actor started.
          {
            source: 'slack',
            connectionId: slack,
            externalId: 'react:C1:200:U1',
            identityExternalId: 'U1',
            type: 'reaction',
            occurredAt: '2026-08-02T11:00:00.000Z',
            ref: '#support',
            payload: { channel: 'C1', message_ts: '200' },
            ingestRunId: slackRun,
          },
        ],
      });
      await recomputeProfiles(tx, 'all');
      await rebuildOrganisations(tx, 'all');
    });
  });

  afterAll(async () => {
    await t?.close();
  });

  // -------------------------------------------------------------------------

  it('lists a full activity page of members in four statements', async () => {
    const counter = countingPool(t.pool);
    counter.reset();
    const page = await t.db.tenant(ws, (tx) =>
      listMembers(tx, {
        limit: 25,
        include: ['activity', 'accounts', 'organisation', 'tags', 'review', 'title'],
      }),
    );
    // Four: settings (which decides what "team" means), the count, erasure
    // constants (so retained twin events do not count), and one WITH carrying
    // every aggregate. The erasure read is once per page, as for the feed;
    // constants avoid a correlated audit lookup per activity. Keep an exact
    // count to catch added reads. BEGIN, SET and set_config are not counted.
    expect(counter.count()).toBe(4);
    // Identity, review, and team-tag relations can be stale independently.
    // Estimate/witness proofs are memoized and independent of page size.
    const probes = counter.probes();
    const estimates = probes.filter((q) => /^\s*explain/i.test(q));
    expect(estimates).toHaveLength(4);
    for (const relation of ['identities', 'review_items', 'member_tags', 'tags'])
      expect(estimates.some((q) => q.includes(`select workspace_id from "${relation}"`))).toBe(
        true,
      );
    expect(probes.length).toBeLessThanOrEqual(9);
    for (const witness of probes.filter((q) => !/^\s*explain/i.test(q)))
      expect(witness).toMatch(
        /(?:team_flag_relation_sample|activity_review_relation_sample|team_tag_relation_sample)\s*$/,
      );
    expect(page.members.length).toBeGreaterThan(0);
    for (const m of page.members) {
      expect(m.activity12w).toHaveLength(12);
      expect(m.accounts).toBeDefined();
      expect(m.tags).toBeDefined();
      expect(m.pendingReview).toBe(0);
    }
  });

  it('adding rows to the page does not add queries', async () => {
    const counter = countingPool(t.pool);
    counter.reset();
    await t.db.tenant(ws, (tx) =>
      listMembers(tx, { limit: 1, include: ['activity', 'accounts', 'tags', 'review'] }),
    );
    const one = counter.count();
    const oneProbes = counter.probes().length;
    counter.reset();
    await t.db.tenant(ws, (tx) =>
      listMembers(tx, { limit: 100, include: ['activity', 'accounts', 'tags', 'review'] }),
    );
    expect(counter.count()).toBe(one);
    expect(counter.probes().length).toBe(oneProbes);
  });

  // -------------------------------------------------------------------------

  /**
   * A domain that is not a domain is the caller's typo, not a bug report.
   *
   * `team_domains` is `z.array(z.string())` on purpose — `@acme.io` and
   * `https://acme.io/` are both accepted and normalised — so only the engine
   * can refuse `acme`. `InvalidTeamDomainError` must be classified as caller
   * input, rather than a server bug, for a missing dot.
   */
  it('refuses a domain that is not one, as a USAGE error rather than a 500', async () => {
    const err = await t.db
      .tenant(ws, (tx) => setWorkspaceSettings(tx, { teamDomains: ['acme'] }))
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(InvalidTeamDomainError);
    const classified = classifyError(err);
    expect(classified.code).toBe('USAGE');
    expect(classified.kind).toBe('invalid_team_domain');
    expect(classified.message).toContain('acme');
    // …and nothing was written.
    expect((await t.db.tenant(ws, (tx) => getWorkspaceSettings(tx))).teamDomains).not.toContain(
      'acme',
    );
  });

  it('a team domain needs a *verified* address; a claim is not enough', async () => {
    await t.db.tenant(ws, async (tx) => {
      await setWorkspaceSettings(tx, { teamDomains: ['@OurCompany.IO'] });
      const settings = await getWorkspaceSettings(tx);
      // Normalised on the way in: one setting, however somebody wrote it.
      expect(settings.teamDomains).toEqual(['ourcompany.io']);

      const all = await listMembers(tx, { limit: 50 });
      const byName = new Map(all.members.map((m) => [m.name ?? '', m.memberId]));
      const team = await teamMemberIds(tx, [...byName.values()]);
      expect(team.has(byName.get('Sam Okafor') as string)).toBe(true);
      // Dana wrote the domain in a profile field. Anybody can.
      expect(team.has(byName.get('Dana Vance') as string)).toBe(false);

      const community = await listMembers(tx, { limit: 50, team: false });
      expect(community.members.map((m) => m.name)).not.toContain('Sam Okafor');
      expect(community.members.map((m) => m.name)).toContain('Dana Vance');
    });
  });

  it('the reserved tag is the other door, for the people a domain cannot reach', async () => {
    await t.db.tenant(ws, async (tx) => {
      const all = await listMembers(tx, { limit: 50 });
      const kit = all.members.find((m) => m.name === 'Kit Lowe');
      expect(kit).toBeDefined();
      await tagMember(tx, { memberId: kit?.memberId as string, tag: 'team' });
      const team = await teamMemberIds(tx, [kit?.memberId as string]);
      expect(team.has(kit?.memberId as string)).toBe(true);
    });
  });

  // -------------------------------------------------------------------------

  it('derives organisations from corporate domains and never from freemail', async () => {
    await t.db.tenant(ws, async (tx) => {
      const page = await listOrganisations(tx, { limit: 50 });
      const keys = page.organisations.map((o) => o.key);
      expect(keys).toContain('domain:lattice.dev');
      expect(keys).toContain('domain:ourcompany.io');
      expect(keys.some((k) => k.includes('gmail'))).toBe(false);

      const lattice = page.organisations.find((o) => o.key === 'domain:lattice.dev');
      expect(lattice?.name).toBe('Lattice');
      expect(lattice?.members).toBe(1);
      // Nobody has told us the headcount, so there is no headcount. A number
      // here would be a guess that reads exactly like a fact.
      expect(lattice?.employees).toBeUndefined();
      expect(lattice?.sources.github).toBe(1);
    });
  });

  it('names an organisation from its domain without inventing a key', () => {
    expect(organisationNameFromDomain('acme.io')).toBe('Acme');
    expect(organisationNameFromDomain('acme-labs.co.uk')).toBe('Acme Labs');
    expect(organisationNameFromDomain('mail.acme.com')).toBe('Acme');
    // The live demo's companies are subdomains of ours. Nobody else's are.
    expect(organisationNameFromDomain('acme-labs-demo.ocmgr.com')).toBe('Acme Labs');
    expect(organisationNameFromDomain('ACME-LABS-DEMO.OCMGR.COM.')).toBe('Acme Labs');
    expect(organisationNameFromDomain('acme-demo。ocmgr.com')).toBe('Acme');
    expect(organisationNameFromDomain('acme-demo.example.com')).toBe('Example');
    expect(organisationNameFromDomain('x-demo.ocmgr.com.evil.com')).toBe('Evil');
    for (const domain of [
      'acme.ocmgr.com',
      'mail.acme-demo.ocmgr.com',
      'acme-demo..ocmgr.com',
      '--demo.ocmgr.com',
      '_-demo.ocmgr.com',
      '-demo.ocmgr.com',
      'demo.ocmgr.com',
    ])
      expect(organisationNameFromDomain(domain), domain).toBe('Ocmgr');
  });

  it('an organisation carries tags from the same vocabulary as people', async () => {
    await t.db.tenant(ws, async (tx) => {
      const result = await tagOrganisation(tx, {
        organisation: 'domain:lattice.dev',
        tag: 'customer',
      });
      expect(result.created).toBe(true);
      const one = await getOrganisation(tx, 'domain:lattice.dev');
      expect(one.tags).toEqual(['customer']);
      expect(one.people.map((p) => p.name)).toEqual(['Priya Raman']);
      const filtered = await listOrganisations(tx, { tags: ['customer'] });
      expect(filtered.organisations.map((o) => o.key)).toEqual(['domain:lattice.dev']);
    });
  });

  // -------------------------------------------------------------------------

  it('explains the loss of the source it names even when the runner-up agrees', () => {
    expect(
      provenanceSentence('name', {
        value: 'Alex',
        rule: 'observed_at',
        chosen_obs: 'newer',
        considered: [
          { obs: 'newer', source: 'github:a', value: 'Alex', lost_on: 'won' },
          { obs: 'older', source: 'github:b', value: 'Alex', lost_on: 'observed_at' },
          { obs: 'latest', source: 'csv:c', value: 'Casey', lost_on: 'source_rank' },
        ],
      }),
    ).toBe('GitHub · CSV import says “Casey”');
  });

  it('compares links using canonical hosts and case-sensitive paths', () => {
    const sentence = (other: string, value = 'https://notes.test/Event') =>
      provenanceSentence(
        'links',
        {
          value,
          rule: 'source_rank',
          chosen_obs: 'one',
          considered: [
            { obs: 'one', source: 'github:a', value, lost_on: 'won' },
            { obs: 'two', source: 'slack:b', value: other, lost_on: 'source_rank' },
          ],
        },
        {
          sourceNames: new Map([
            ['github:a', 'Code'],
            ['slack:b', 'Chat'],
          ]),
        },
      );
    expect(sentence('https://www.notes.test/Event/')).toBe('Code, agrees with Chat');
    expect(sentence('https://notes.test/event')).toBe(
      'Code · Chat says “https://notes.test/event”',
    );
    expect(sentence('github.com/ada', 'https://github.com/Ada')).toBe('Code, agrees with Chat');
  });

  it('turns the golden record’s why into a sentence', () => {
    expect(
      provenanceSentence('name', {
        value: 'Priya Raman',
        rule: 'source_rank',
        chosen_obs: 'o1',
        considered: [
          { obs: 'o1', source: 'slack:i1', value: 'Priya Raman', lost_on: 'won' },
          { obs: 'o2', source: 'github:i2', value: 'Priya Raman', lost_on: 'source_rank' },
        ],
      }),
    ).toBe('Slack, agrees with GitHub');

    expect(
      provenanceSentence('bio', {
        value: 'Staff Engineer',
        rule: 'observed_at',
        chosen_obs: 'o1',
        considered: [
          { obs: 'o1', source: 'github:i2', value: 'Staff Engineer', lost_on: 'won' },
          { obs: 'o2', source: 'slack:i1', value: 'Engineer', lost_on: 'observed_at' },
        ],
      }),
    ).toBe('GitHub bio, newer than Slack');

    expect(
      provenanceSentence('location', {
        value: 'Bengaluru',
        rule: 'source_rank',
        chosen_obs: 'o1',
        considered: [
          { obs: 'o1', source: 'slack:i1', value: 'Bengaluru', lost_on: 'won' },
          { obs: 'o2', source: 'github:i2', value: 'Bangalore', lost_on: 'source_rank' },
        ],
      }),
    ).toBe('Slack · GitHub says “Bangalore”');

    expect(
      provenanceSentence(
        'email',
        {
          value: 'priya@lattice.dev',
          rule: 'only_candidate',
          chosen_obs: 'o1',
          considered: [
            { obs: 'o1', source: 'github:i2', value: 'priya@lattice.dev', lost_on: 'won' },
          ],
        },
        { verifiedObs: new Set(['o1']) },
      ),
    ).toBe('GitHub, verified');

    expect(
      provenanceSentence('name', {
        value: 'Priya',
        rule: 'override',
        chosen_obs: 'override:m1:name',
        considered: [],
      }),
    ).toBe('Set by hand');

    // Nothing to say is `null`, not an empty sentence: the card then draws no
    // provenance line rather than an empty one.
    expect(
      provenanceSentence(
        'name',
        {
          rule: 'observed_at',
          chosen_obs: 'one',
          value: 'Ada',
          considered: [
            { obs: 'one', source: 'generic:first', value: 'Ada', lost_on: 'won' },
            { obs: 'two', source: 'generic:second', value: 'Ada', lost_on: 'observed_at' },
          ],
        },
        {
          sourceNames: new Map([
            ['generic:first', 'Product sign-ups'],
            ['generic:second', 'Meetup RSVPs'],
          ]),
        },
      ),
    ).toBe('Product sign-ups, agrees with Meetup RSVPs');
    expect(provenanceSentence('name', undefined)).toBeNull();
  });

  it('says “Email domain” for a company nobody stated', async () => {
    await t.db.tenant(ws, async (tx) => {
      const all = await listMembers(tx, { limit: 50 });
      // Two members carry this name until the matcher runs — the GitHub
      // account and the Slack one — and only the GitHub one has the address.
      const priya = all.members.find(
        (m) => m.name === 'Priya Raman' && m.sources.includes('github'),
      );
      const rows = await memberProvenance(tx, priya?.memberId as string);
      const company = rows.rows.find((r) => r.field === 'company');
      expect(company?.value).toEqual(['Lattice']);
      expect(company?.sentence).toBe('Email domain');
      expect(company?.derived).toBe(true);
      const email = rows.rows.find((r) => r.field === 'email');
      const [connection] = await tx
        .select({ name: schema.connections.name })
        .from(schema.connections)
        .where(sql`${schema.connections.id} = ${github}::uuid`);
      expect(email?.sentence).toBe(`${connection?.name}, verified`);
    });
  });

  // -------------------------------------------------------------------------

  it('flags an unanswered question and leaves an answered one alone', async () => {
    await t.db.tenant(ws, async (tx) => {
      const feed = await listActivity(tx, {
        limit: 50,
        include: ['actor', 'status'],
        source: 'slack',
      });
      const unanswered = feed.events.find(
        (e) => e.id !== undefined && e.threadRef === 'slack:C1:100',
      );
      // Find the *root* by name: the reply carries the same `threadRef`, so
      // an arbitrary `find` could select the reply instead.
      const byExternal = new Map(feed.events.map((e) => [e.id, e]));
      const root = feed.events.find(
        (e) => e.threadRef === 'slack:C1:200' && e.occurredAt.startsWith('2026-08-02T09'),
      );
      expect(byExternal.size).toBeGreaterThan(0);
      expect(unanswered?.connectionName).toBeTruthy();
      expect(unanswered?.needsReply).toBe(true);
      // Something landed in that thread afterwards, so it is not waiting.
      expect(root?.needsReply).toBe(false);
    });
  });

  it('a reply is not a second unanswered question, and answering counts', async () => {
    await t.db.tenant(ws, async (tx) => {
      const feed = await listActivity(tx, {
        limit: 50,
        include: ['actor', 'status'],
        source: 'slack',
      });
      const thread = feed.events.filter((e) => e.threadRef === 'slack:C1:200');
      // Root at 09:00, reply at 10:00, reaction at 11:00 — three rows, one
      // conversation, and nothing in it is waiting on anybody.
      expect(thread.length).toBe(3);
      expect(thread.every((e) => e.needsReply === false)).toBe(true);

      // Dropping the reaction must leave the root answered by the reply.
      // Comparing against an arbitrary event in the thread would make the
      // answer depend on which event is selected.
      const reaction = thread.find((e) => e.type === 'reaction');
      await tx.execute(sql`update ${schema.activityEvents} set thread_ref = null
        where id = ${reaction?.id as string}::uuid`);
      const after = await listActivity(tx, {
        limit: 50,
        include: ['actor', 'status'],
        source: 'slack',
      });
      const root = after.events.find(
        (e) => e.threadRef === 'slack:C1:200' && e.occurredAt.startsWith('2026-08-02T09'),
      );
      const reply = after.events.find(
        (e) => e.threadRef === 'slack:C1:200' && e.occurredAt.startsWith('2026-08-02T10'),
      );
      expect(root?.needsReply).toBe(false);
      // The reply is not a root, so it is never the thing waiting for an answer.
      expect(reply?.needsReply).toBe(false);
      await tx.execute(sql`update ${schema.activityEvents} set thread_ref = 'slack:C1:200'
        where id = ${reaction?.id as string}::uuid`);
    });
  });

  it('a question from the team is not the community waiting on the team', async () => {
    await t.db.tenant(ws, async (tx) => {
      const feed = await listActivity(tx, { limit: 50, include: ['status'], source: 'slack' });
      const question = feed.events.find((e) => e.threadRef === 'slack:C1:100');
      expect(question?.needsReply).toBe(true);

      // The asker becomes staff. `include: ["status"]` alone must still check
      // team membership, or our own questions would be flagged as though the
      // community were waiting on us.
      await tagMember(tx, { memberId: question?.memberId as string, tag: 'team' });
      const after = await listActivity(tx, { limit: 50, include: ['status'], source: 'slack' });
      expect(after.events.find((e) => e.threadRef === 'slack:C1:100')?.needsReply).toBe(false);
      await untagMember(tx, { memberId: question?.memberId as string, tag: 'team' });
    });
  });

  it('“we cannot tell” is not “nobody replied”', async () => {
    await t.db.tenant(ws, async (tx) => {
      // The GitHub fixtures record no thread at all.
      await tx.execute(sql`update ${schema.activityEvents} set thread_ref = null where true`);
      const feed = await listActivity(tx, { limit: 50, include: ['actor', 'status'] });
      expect(feed.events.every((e) => e.needsReply === false)).toBe(true);
      // Put it back for anything that runs after this.
      await tx.execute(sql`update ${schema.activityEvents} set thread_ref = 'slack:C1:100'
        where external_id = 'msg:C1:100'`);
    });
  });

  it('drops reactions when the caller asked for what people started', async () => {
    await t.db.tenant(ws, async (tx) => {
      const all = await listActivity(tx, { limit: 50, source: 'slack' });
      const started = await listActivity(tx, {
        limit: 50,
        source: 'slack',
        initiatedByMember: true,
      });
      expect(all.events.some((e) => e.type === 'reaction')).toBe(true);
      expect(started.events.some((e) => e.type === 'reaction')).toBe(false);
    });
  });

  // -------------------------------------------------------------------------

  it('the histogram’s bars add up to the count beside them', async () => {
    await t.db.tenant(ws, async (tx) => {
      // The fixture's activity is dated August 2026 and the histogram is the
      // last twelve weeks from now, so the fixture ages out of it: bring one
      // message inside the window first (restored at the end).
      await tx.execute(sql`update ${schema.activityEvents}
        set occurred_at = now() - interval '1 day' where external_id = 'msg:C1:100'`);
      const before = await listMembers(tx, { limit: 50, include: ['activity'] });
      const actor = before.members.find((m) => (m.activityCount ?? 0) > 0);
      expect(actor).toBeDefined();

      // A connector can report a future timestamp. An event outside every
      // histogram bucket must not count towards the total.
      await tx.execute(sql`update ${schema.activityEvents}
        set occurred_at = now() + interval '30 days' where external_id = 'msg:C1:100'`);
      const after = await listMembers(tx, { limit: 50, include: ['activity'] });
      for (const m of after.members) {
        expect((m.activity12w ?? []).reduce((a, b) => a + b, 0)).toBe(m.activityCount);
      }
      await tx.execute(sql`update ${schema.activityEvents}
        set occurred_at = '2026-08-01T09:00:00Z' where external_id = 'msg:C1:100'`);
    });
  });

  it('the reserved tag cannot be renamed away or deleted', async () => {
    await t.db.tenant(ws, async (tx) => {
      const all = await listMembers(tx, { limit: 50 });
      const kit = all.members.find((m) => m.name === 'Kit Lowe');
      await tagMember(tx, { memberId: kit?.memberId as string, tag: 'team' });

      // Renaming it does not rename a label: it silently puts everybody
      // carrying it back into every count, with nothing on screen to say why.
      await expect(updateTag(tx, { tag: 'team', name: 'staff' })).rejects.toThrow(/reserved/i);
      await expect(deleteTag(tx, { tag: 'team' })).rejects.toThrow(/reserved/i);
      // …and no other tag may become a second `team`.
      await createTag(tx, { name: 'not-team-yet' });
      await expect(updateTag(tx, { tag: 'not-team-yet', name: 'Team' })).rejects.toThrow(
        /reserved/i,
      );
      expect((await teamMemberIds(tx, [kit?.memberId as string])).size).toBe(1);
      await untagMember(tx, { memberId: kit?.memberId as string, tag: 'team' });
    });
  });

  it('deleting a tag takes its organisation assignments with it', async () => {
    await t.db.tenant(ws, async (tx) => {
      await tagOrganisation(tx, { organisation: 'domain:ourcompany.io', tag: 'partner' });
      expect((await getOrganisation(tx, 'domain:ourcompany.io')).tags).toEqual(['partner']);
      const deleted = await deleteTag(tx, { tag: 'partner' });
      // An assignment is current state, not history (ADR 0023), and an
      // organisation's assignment is no less of one than a member's — a leftover
      // row here keeps an emptied organisation alive through every rebuild.
      expect(deleted.organisations).toBe(1);
      expect((await getOrganisation(tx, 'domain:ourcompany.io')).tags).toEqual([]);
      const rows = await tx.execute<{ n: number }>(sql`
        select count(*)::int as n from ${schema.organisationTags}
      `);
      expect(rows.rows[0]?.n).toBe(1); // only the "customer" tag on Lattice
    });
  });

  it('paging an organisation’s people counts the filter, not the company', async () => {
    await t.db.tenant(ws, async (tx) => {
      // ourcompany.io holds Sam (staff, verified) and Dana (a claim).
      const everybody = await getOrganisation(tx, 'domain:ourcompany.io');
      expect(everybody.members).toBe(1);
      expect(everybody.peopleTotal).toBe(2);

      const community = await getOrganisation(tx, 'domain:ourcompany.io', { team: false });
      expect(community.people.map((p) => p.name)).toEqual(['Dana Vance']);
      // Headline counts always exclude staff, even when the people page includes them.
      // `peopleTotal` is still what the page is a page of, and paging off it
      // is what stops a next page that comes back empty.
      expect(community.members).toBe(1);
      expect(community.peopleTotal).toBe(1);
      expect(community.nextCursor).toBeUndefined();
    });
  });

  it('an address with two @ signs lands in one company, not two', () => {
    // `value_norm` keeps its raw form when `normaliseEmail` rejects it; the
    // TS and SQL halves must agree on which `@` separates the domain.
    expect(emailDomain('a@b@acme.io')).toBe('acme.io');
  });

  // -------------------------------------------------------------------------

  it('returns the review items with one foot in a member, far side named', async () => {
    await t.db.tenant(ws, async (tx) => {
      const all = await listMembers(tx, { limit: 50 });
      const priya = all.members.find((m) => m.name === 'Priya Raman');
      const result = await listMemberReviewItems(tx, priya?.memberId as string);
      // No review items in this fixture; the shape is what matters.
      expect(result.memberId).toBe(priya?.memberId);
      expect(result.items).toEqual([]);
    });
  });
});
