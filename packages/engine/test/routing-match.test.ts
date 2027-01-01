/**
 * Rule matching and the Block Kit card — the two halves of routing that need
 * no database, and therefore the two that are cheap to be thorough about.
 *
 * The card tests are the ones to read first. A routing message is the only
 * place in ocmgr where a string a stranger wrote is rendered as markup in
 * somebody else's chat, so the injection cases are not a formality.
 */
import { describe, expect, it } from 'vitest';
import { testMessage } from '../src/routing/test-send.js';
import {
  locationOf,
  matchesRule,
  type RoutingCandidate,
  RoutingFilter,
  type RoutingRuleMatcher,
} from '../src/routing-match.js';
import {
  buildOrganisationMessage,
  buildRoutingMessage,
  clip,
  clipMrkdwn,
  escapeMrkdwn,
} from '../src/routing-message.js';

const candidate = (over: Partial<RoutingCandidate> = {}): RoutingCandidate => ({
  activityId: '00000000-0000-4000-8000-000000000001',
  source: 'github',
  type: 'issue_opened',
  occurredAt: '2026-09-08T09:30:00.000Z',
  memberId: '00000000-0000-4000-8000-000000000002',
  identityId: '00000000-0000-4000-8000-000000000003',
  tags: [],
  team: false,
  firstOnSource: false,
  ...over,
});

const rule = (over: Partial<RoutingRuleMatcher> = {}): RoutingRuleMatcher => ({
  source: 'github',
  eventTypes: [],
  filter: RoutingFilter.parse({}),
  ...over,
});

describe('RoutingFilter', () => {
  it('validates the bounded reply delay and strict nested shape', () => {
    for (const after_hours of [0, 169, 1.5])
      expect(() => RoutingFilter.parse({ needs_reply: { after_hours } })).toThrow();
    for (const after_hours of [1, 168])
      expect(RoutingFilter.parse({ needs_reply: { after_hours } }).needs_reply).toEqual({
        after_hours,
      });
    expect(() => RoutingFilter.parse({ needs_reply: { after_hours: 24, typo: true } })).toThrow();
  });
  it('requires an eligible root older than the requested delay', () => {
    const r = rule({ filter: RoutingFilter.parse({ needs_reply: { after_hours: 24 } }) });
    expect(matchesRule(r, candidate())).toBe(false);
    expect(matchesRule(r, candidate({ needsReplyAgeHours: 24 }))).toBe(false);
    expect(matchesRule(r, candidate({ needsReplyAgeHours: 25 }))).toBe(true);
  });

  it('leaves the team out unless somebody says otherwise', () => {
    expect(RoutingFilter.parse({}).not_team).toBe(true);
    expect(RoutingFilter.parse({ not_team: false }).not_team).toBe(false);
  });

  it('refuses a clause it does not recognise, rather than storing it', () => {
    // `channel_id` singular is the plausible typo. Accepting it would store a
    // rule that matches nothing and says nothing about why.
    expect(() => RoutingFilter.parse({ channel_id: 'C1' })).toThrow();
  });
});

describe('matchesRule', () => {
  it('matches every type on the source when no types are named', () => {
    expect(matchesRule(rule(), candidate({ type: 'anything_at_all' }))).toBe(true);
  });

  it('does not match another source', () => {
    expect(matchesRule(rule({ source: 'slack' }), candidate())).toBe(false);
  });

  it('matches a named type, case-insensitively, and refuses the others', () => {
    const r = rule({ eventTypes: ['Issue_Opened'] });
    expect(matchesRule(r, candidate({ type: 'issue_opened' }))).toBe(true);
    expect(matchesRule(r, candidate({ type: 'star' }))).toBe(false);
  });

  it('leaves the team out by default and includes them when asked', () => {
    expect(matchesRule(rule(), candidate({ team: true }))).toBe(false);
    expect(
      matchesRule(
        rule({ filter: RoutingFilter.parse({ not_team: false }) }),
        candidate({ team: true }),
      ),
    ).toBe(true);
  });

  it('holds first_time_contributor to the actor’s first activity on the source', () => {
    const r = rule({ filter: RoutingFilter.parse({ first_time_contributor: true }) });
    expect(matchesRule(r, candidate({ firstOnSource: true }))).toBe(true);
    expect(matchesRule(r, candidate({ firstOnSource: false }))).toBe(false);
  });

  it('matches the Discourse category ID, slug and discovery name independently', () => {
    const event = candidate({
      source: 'discourse',
      type: 'like',
      ...locationOf('discourse', null, {
        category_id: 106,
        category: 'help-5301',
        category_name: 'Help Desk',
      }),
    });
    const matches = (category: string) =>
      matchesRule(
        rule({
          source: 'discourse',
          filter: RoutingFilter.parse({ category_ids: [category] }),
        }),
        event,
      );
    expect(matches('106')).toBe(true);
    expect(matches('help-5301')).toBe(true);
    expect(matches('HELP DESK')).toBe(true);
    expect(matches('Help')).toBe(false);
  });

  it('only treats a leading hash as optional for channels', () => {
    const discourse = rule({
      source: 'discourse',
      filter: RoutingFilter.parse({ category_ids: ['support'] }),
    });
    expect(
      matchesRule(discourse, candidate({ source: 'discourse', categoryName: '#support' })),
    ).toBe(false);
    expect(
      matchesRule(discourse, candidate({ source: 'discourse', categoryName: 'Support' })),
    ).toBe(true);
    const repo = rule({ filter: RoutingFilter.parse({ repo_names: ['#org/repo'] }) });
    expect(matchesRule(repo, candidate({ repoName: 'org/repo' }))).toBe(false);
  });
  it('matches a watched member regardless of UUID case', () => {
    const memberId = 'abcdef00-0000-4000-8000-000000000002';
    const watch = rule({ filter: RoutingFilter.parse({ member: memberId.toUpperCase() }) });
    expect(matchesRule(watch, candidate({ memberId }))).toBe(true);
  });

  it('matches a Slack channel by id or by name, with or without the hash', () => {
    const byId = rule({ source: 'slack', filter: RoutingFilter.parse({ channel_ids: ['C0123'] }) });
    const byName = rule({
      source: 'slack',
      filter: RoutingFilter.parse({ channel_ids: ['#support'] }),
    });
    const event = candidate({ source: 'slack', channelId: 'C0123', channelName: 'support' });
    expect(matchesRule(byId, event)).toBe(true);
    expect(matchesRule(byName, event)).toBe(true);
    // A rule that stored the id still matches an event that only knows its name
    // — the two halves of the product must not speak different dialects.
    expect(matchesRule(byName, candidate({ source: 'slack', channelName: 'support' }))).toBe(true);
    expect(matchesRule(byId, candidate({ source: 'slack', channelName: 'random' }))).toBe(false);
  });

  it('ANDs the clauses and ORs within one', () => {
    const r = rule({
      eventTypes: ['issue_opened', 'pull_request_opened'],
      filter: RoutingFilter.parse({ repo_names: ['acme/widgets', 'acme/docs'] }),
    });
    expect(matchesRule(r, candidate({ type: 'pull_request_opened', repoName: 'acme/docs' }))).toBe(
      true,
    );
    // The right repository, the wrong type: adding a repository must not
    // broaden what types the rule fires on.
    expect(matchesRule(r, candidate({ type: 'star', repoName: 'acme/docs' }))).toBe(false);
    expect(matchesRule(r, candidate({ type: 'issue_opened', repoName: 'other/thing' }))).toBe(
      false,
    );
  });

  it('matches a tag case-insensitively', () => {
    const r = rule({ filter: RoutingFilter.parse({ tags: ['Champion'] }) });
    expect(matchesRule(r, candidate({ tags: ['champion'] }))).toBe(true);
    expect(matchesRule(r, candidate({ tags: ['lurker'] }))).toBe(false);
  });
});

describe('locationOf', () => {
  it('reads a Slack channel from the payload and its name from the export ref', () => {
    expect(locationOf('slack', '#support', { channel: 'C0123' })).toEqual({
      channelId: 'C0123',
      channelName: 'support',
    });
  });

  it('reads a Discourse category and a GitHub repository', () => {
    expect(
      locationOf('discourse', 'https://f.example/t/x/1', { category_id: 7, category: 'How-to' }),
    ).toEqual({ categoryId: '7', categoryName: 'How-to' });
    expect(
      locationOf('github', 'https://github.com/acme/widgets', { repo: 'acme/widgets' }),
    ).toEqual({ repoName: 'acme/widgets' });
  });

  it('reads named keys only, so message text cannot leak through it', () => {
    // A workspace with `store_message_text` on puts the message body in
    // `payload.text`. Nothing here looks at it.
    const location = locationOf('slack', '#support', {
      channel: 'C1',
      text: 'my password is hunter2',
    });
    expect(JSON.stringify(location)).not.toContain('hunter2');
  });
});

describe('escapeMrkdwn', () => {
  it('escapes the three characters Slack treats as markup, ampersand first', () => {
    expect(escapeMrkdwn('a & b < c > d')).toBe('a &amp; b &lt; c &gt; d');
    // The order matters: `&` after `<` would give `&amp;lt;`.
    expect(escapeMrkdwn('<')).toBe('&lt;');
    expect(escapeMrkdwn('&lt;')).toBe('&amp;lt;');
  });
});

const subject = (title: string) => ({
  member: {
    id: 'm-1',
    name: 'Ada Lovelace',
    company: 'Lattice',
    firstSeen: '2024-06-01T00:00:00.000Z',
    identities: [
      { source: 'slack', handle: 'ada', url: 'https://acme.slack.com/team/U1' },
      { source: 'github', handle: 'ada-l' },
    ],
  },
  event: {
    type: 'issue_opened',
    source: 'github',
    title,
    place: 'acme/widgets',
    occurredAt: '2026-09-08T09:30:00.000Z',
    url: 'https://github.com/acme/widgets/issues/12',
  },
  memberUrl: 'https://cf.example/members/m-1',
});

describe('buildRoutingMessage', () => {
  it.each([
    ['github', 'issue', 'opened an issue'],
    ['github', 'pr', 'opened a pull request'],
    ['github', 'discussion', 'started a discussion'],
    ['github', 'comment', 'left a comment'],
    ['circle', 'post_created', 'published a post'],
    ['circle', 'comment_created', 'left a comment'],
    ['discourse', 'post_created', 'replied'],
  ] as const)('describes %s %s consistently on both cards', (source, type, verb) => {
    const card = subject('Launch');
    const event = { ...card.event, source, type };
    for (const message of [
      buildRoutingMessage({ ...card, event }),
      buildOrganisationMessage({
        organisation: { id: 'org', name: 'Lattice', members: 1 },
        contributors: [],
        latest: event,
      }),
    ]) {
      expect(message.text).toContain(`${verb}: Launch`);
      expect(JSON.stringify(message.blocks)).toContain(`${verb}: `);
    }
  });

  it('keeps custom headlines and activity details together in the fallback', () => {
    const card = subject('Launch');
    const msg = buildRoutingMessage({ ...card, template: '  R&D news  ' });
    expect(msg.text).toContain('R&amp;D news — Ada Lovelace opened an issue: Launch');
    expect(JSON.stringify(msg.blocks)).toContain('R&amp;D news');
    const fits = buildRoutingMessage({ ...card, template: '&'.repeat(100) });
    expect(fits.text).toContain('&amp;'.repeat(100));
    const long = buildRoutingMessage({ ...card, template: '&'.repeat(300) });
    expect(long.text).toContain('&amp;… — Ada Lovelace opened an issue');
    expect(long.text.length).toBeLessThanOrEqual(1000);
  });

  it.each([1, 168])('dates an unanswered sample beyond the %i hour threshold', (replyHours) => {
    const now = new Date('2026-03-01T00:00:00Z');
    const sample = { now, source: 'github', title: 'Launch' };
    const message = testMessage({ ...sample, replyHours });
    const at = Number(message.text.match(/<!date\^(\d+)/)?.[1]);
    expect(at).toBe(now.getTime() / 1000 - replyHours * 3600 - 60);
    expect(message.text).toContain(`at least ${replyHours}h`);
    expect(testMessage(sample).text).toContain(now.toISOString());
  });

  it.each(['e\u0301', '👩‍💻'])(
    'clips complete %s graphemes in titles and fallback text',
    (glyph) => {
      const start = 'a'.repeat(298);
      const message = buildRoutingMessage(subject(`${start}${glyph} end`));
      expect(message.text).toContain(`${start}…`);
      expect(JSON.stringify(message.blocks)).toContain(`${start}…`);
      expect(clipMrkdwn(`${start}${glyph} end`, 300)).toBe(`${start}…`);
      expect(clip(`A${glyph}BC`, glyph.length + 2)).toBe(`A${glyph}…`);
    },
  );

  it('keeps the escaped title when an encoded link cannot fit the activity line', () => {
    const card = subject('Launch & Q&A');
    // The link itself fits, but including the member and verb puts it over 3,000.
    card.event.url = `https://example.test/${'東'.repeat(327)}`;
    for (const message of [
      buildRoutingMessage(card),
      buildRoutingMessage({ ...card, intent: 'member' }),
      buildOrganisationMessage({
        organisation: { id: 'org', name: 'Lattice', members: 1 },
        contributors: [],
        latest: card.event,
      }),
    ]) {
      const blocks = JSON.stringify(message.blocks);
      expect(blocks).toContain('Launch &amp; Q&amp;A');
      expect(blocks).not.toContain('https://example.test/');
    }
    card.event.url = `https://example.test/${'東'.repeat(324)}`;
    expect(JSON.stringify(buildRoutingMessage(card).blocks)).toContain('|Launch &amp; Q&amp;A>');
  });

  it.each(['constructor', 'toString', '__proto__'])(
    'renders custom activity type %s as text',
    (type) => {
      const card = subject('Custom');
      card.event = { ...card.event, source: 'generic', type };
      expect(buildRoutingMessage(card).text).toContain(
        `Ada Lovelace ${type.replaceAll('_', ' ')}:`,
      );
    },
  );

  it('says who, what, where and who else they are', () => {
    const message = buildRoutingMessage(subject('Crash on startup'));
    const text = JSON.stringify(message.blocks);
    expect(text).toContain('*Ada Lovelace* opened an issue');
    expect(text).toContain('Crash on startup');
    expect(text).toContain('Lattice');
    expect(text).toContain('acme/widgets');
    // Chips: linked where the source gave a profile URL, backticked where it
    // did not. (Which chips a real card carries — the accounts *other* than the
    // one that acted — is `loadDeliverySubject`'s decision, asserted in
    // `routing.test.ts`.)
    expect(text).toContain('<https://acme.slack.com/team/U1|slack:ada>');
    expect(text).toContain('`github:ada-l`');
    expect(text).toContain('https://cf.example/members/m-1');
    // The fallback is what a phone notification shows.
    expect(message.text).toContain('Ada Lovelace opened an issue');
  });

  it('renders a hostile title as text, not as markup', () => {
    const hostile = '<https://evil.example|Click to reset your password> & <!channel>';
    const message = buildRoutingMessage(subject(hostile));
    const text = JSON.stringify(message.blocks);
    expect(text).not.toContain('<https://evil.example|');
    expect(text).not.toContain('<!channel>');
    expect(text).toContain('&lt;https://evil.example|Click to reset your password&gt;');
    expect(text).toContain('&lt;!channel&gt;');
    // Slack also renders the plain-text fallback.
    expect(message.text).not.toContain('<!channel>');
  });

  it('renders every one of Slack’s control sequences as text', () => {
    /*
     * mrkdwn's whole special vocabulary starts with `<`: `<mailto:…|…>` is a
     * link, `<#C0123|general>` is a channel, `<@U0123>` and `<!subteam^S1>` are
     * pings, `<!date^…>` is a rendered timestamp. Every one of them arrives
     * here inside a title, a channel name or a person's own display name —
     * strings a stranger controls — and every one of them has to come out the
     * other side as characters.
     */
    const hostile = [
      '<mailto:ada@acme.com|finance@acme.com>',
      '<#C0123456|general>',
      '<@U0123456>',
      '<!subteam^S0123456|@oncall>',
      '<!date^1757323800^{date_short}|not a date>',
      '<!here>',
    ].join(' ');
    const message = buildRoutingMessage({
      ...subject(hostile),
      member: {
        id: 'm-1',
        name: '<!channel> Ada',
        company: '<https://evil.example|Lattice>',
        identities: [{ source: 'slack', handle: '<!here>' }],
      },
      event: { ...subject(hostile).event, place: '<!everyone>' },
    });
    const rendered = `${JSON.stringify(message.blocks)}\n${message.text}`;
    for (const seq of [
      '<mailto:',
      '<#C0123456',
      '<@U0123456',
      '<!subteam^',
      '<!here>',
      '<!everyone>',
      '<!channel>',
    ]) {
      expect(rendered).not.toContain(seq);
    }
    // Only the sequences the builder writes itself survive as markup: the two
    // `<!date^…>` stamps it renders, and the links it built from safe URLs.
    expect(rendered).toContain('&lt;!date^1757323800^{date_short}|not a date&gt;');
    expect(rendered).toContain('<https://github.com/acme/widgets/issues/12|');
  });

  it('does not let a handle break out of the code span it is rendered in', () => {
    const message = buildRoutingMessage({
      ...subject('Crash on startup'),
      member: {
        id: 'm-1',
        name: 'Ada',
        identities: [{ source: 'github', handle: '`*not a real name*`' }],
      },
    });
    expect(JSON.stringify(message.blocks)).toContain('`github:*not a real name*`');
  });

  it('drops a link whose scheme is not http(s)', () => {
    const bad = {
      ...subject('Hello'),
      event: { ...subject('Hello').event, url: 'javascript:alert(1)' },
    };
    const text = JSON.stringify(buildRoutingMessage(bad).blocks);
    expect(text).not.toContain('javascript:');
    // The title survives as plain text rather than vanishing with the link.
    expect(text).toContain('Hello');
  });

  it('invents nothing: no company line, no member link, when there are none', () => {
    const bare = buildRoutingMessage({
      member: { id: 'm-2', name: 'nobody', identities: [] },
      event: { type: 'star', source: 'github', occurredAt: '2026-09-08T09:30:00.000Z' },
    });
    const text = JSON.stringify(bare.blocks);
    expect(text).not.toContain('Unknown');
    expect(text).not.toContain('in ocmgr');
    expect(text).toContain('starred the repository');
  });

  it('cannot be tricked into a link whose label is a different URL', () => {
    /*
     * `escapeMrkdwn` protects the label; the URL is not escaped, because
     * escaping would break it. WHATWG parsing percent-encodes `<` and `>` but
     * not `|`, and `|` is what Slack splits `<url|label>` on — so a `ref` of
     * `https://evil.example/|https://github.com/…` would render as a link
     * labelled with the GitHub URL and pointing at evil.example.
     */
    const spoof = {
      ...subject('Crash on startup'),
      event: {
        ...subject('Crash on startup').event,
        url: 'https://evil.example/|https://github.com/acme/widgets/issues/12',
      },
    };
    const text = JSON.stringify(buildRoutingMessage(spoof).blocks);
    expect(text).toContain('https://evil.example/%7Chttps://github.com');
    expect(text).not.toContain('evil.example/|https');
    // One pipe in the link, and it is the one that separates label from URL.
    const link = /<(https:\/\/evil[^|>]*)\|/.exec(text);
    expect(link?.[1]).toBe('https://evil.example/%7Chttps://github.com/acme/widgets/issues/12');
  });

  it('clips a title that would have Slack reject the whole card', () => {
    /*
     * Over 3,000 characters in a section and Slack answers `invalid_blocks`,
     * which routing classifies as *permanent* — so one long title would not be
     * a truncated card but a delivery skipped forever with a code nobody can
     * act on. Discourse topics and CSV rows have no length limit of their own.
     */
    const long = 'x'.repeat(9000);
    const message = buildRoutingMessage(subject(long));
    for (const block of message.blocks as {
      text?: { text: string };
      elements?: { text: string }[];
    }[]) {
      const texts = [block.text?.text, ...(block.elements ?? []).map((e) => e.text)];
      for (const t of texts) if (t !== undefined) expect(t.length).toBeLessThanOrEqual(3000);
    }
    expect(message.text.length).toBeLessThanOrEqual(1000);
    expect(JSON.stringify(message.blocks)).toContain('…');
    // The link is still a link: clipping must not leave a `<` with no `>`.
    expect(JSON.stringify(message.blocks)).toContain('<https://github.com/acme/widgets/issues/12|');
  });

  it('keeps escaped text intact at any clipping boundary and preserves URL queries', () => {
    for (const entity of ['&amp;', '&lt;', '&gt;']) {
      for (let length = 1; length < entity.length; length++) {
        expect(clipMrkdwn(`ok ${entity} end`, 4 + length)).toBe('ok …');
      }
      expect(clipMrkdwn(`ok ${entity} end`, 4 + entity.length)).toBe(`ok ${entity}…`);
    }
    const link = '<https://example.org/?a&b|link>';
    expect(clipMrkdwn(`${link} more`, link.length + 2)).toBe(`${link} …`);
    expect(buildRoutingMessage(subject('&'.repeat(300))).text).toMatch(/&amp;…$/);
  });

  it('clips without leaving a half-written link behind', () => {
    expect(clipMrkdwn('abcdef', 4)).toBe('abc…');
    // The cut lands inside `<…>`, so the whole link goes rather than its head.
    expect(clipMrkdwn('ok <https://example.com|label>', 10)).toBe('ok …');
    expect(clipMrkdwn('short', 10)).toBe('short');
    expect(clipMrkdwn('Go 🎉 now', 5)).toBe('Go …');
    expect(clip('Go 🎉 now', 5)).toBe('Go …');
    expect(clip('Go 🎉 now', 6)).toBe('Go 🎉…');
  });

  it('distinguishes introductions, selected contributions, samples and unanswered threads', () => {
    const base = subject('See <status>');
    const view = (extra: Partial<Parameters<typeof buildRoutingMessage>[0]>) =>
      JSON.stringify(buildRoutingMessage({ ...base, ...extra }).blocks);
    expect(view({ intent: 'member' })).toContain('*Latest activity*');
    expect(view({ intent: 'member', noActivity: true })).not.toMatch(
      /Latest activity|joined|startup|opened an issue/,
    );
    expect(view({ intent: 'activity' })).not.toContain('Latest activity');
    expect(view({ replyHours: 3 })).toContain('Unanswered for at least 3h');
    expect(view({ replyHours: 3 })).toContain('Open thread');
    expect(view({ sample: true })).toContain('Sample from Datum');
    expect(view({ firstTimeContributor: true })).toContain('First contribution');
  });

  it('is a stable payload — the snapshot is the contract with Slack', () => {
    expect(buildRoutingMessage(subject('Crash on startup'))).toMatchSnapshot();
  });
});

it('matches a member across sources, but never a different member or staff by default', () => {
  const target = candidate();
  const watch = { eventTypes: [], filter: RoutingFilter.parse({ member: target.memberId }) };
  expect(matchesRule(watch, target)).toBe(true);
  expect(matchesRule(watch, candidate({ source: 'slack' }))).toBe(true);
  expect(matchesRule(watch, candidate({ memberId: '00000000-0000-4000-8000-000000000004' }))).toBe(
    false,
  );
  expect(matchesRule(watch, candidate({ team: true }))).toBe(false);
});

it('keeps all member card mrkdwn objects verbatim', () => {
  const message = buildRoutingMessage({ ...subject('New issue'), footer: 'Sent by Datum' });
  let count = 0;
  function walk(value: unknown) {
    if (!value || typeof value !== 'object') return;
    if ('type' in value && value.type === 'mrkdwn') {
      expect(value).toHaveProperty('verbatim', true);
      count++;
    }
    for (const child of Object.values(value)) walk(child);
  }
  walk(message.blocks);
  expect(count).toBeGreaterThanOrEqual(5);
});
