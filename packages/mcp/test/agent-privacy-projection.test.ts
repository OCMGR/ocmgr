import { agentTextScrubber, MEMBER_REFERENCE_RE, maskPhonesIn, memberRef } from '@ocmgr/core';
import type { TenantTx } from '@ocmgr/db';
import { personalOrganisationReferences, SecretInConfigError } from '@ocmgr/engine';
import { agentGraph } from '@ocmgr/events';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { invokeTool, projectPseudonymous } from '../src/agent-privacy.js';
import type { ToolContext } from '../src/context.js';
import { renderError } from '../src/server.js';
import { TOOLS_BY_NAME } from '../src/tools/index.js';

const id = 'aaaa0000-0000-4000-8000-000000000001';
const identity = 'bbbb0000-0000-4000-8000-000000000001';
const known = {
  id,
  values: ['Ada Example', 'ada-github', 'ada@example.com'],
  identityIds: [identity],
  resolvable: [
    'email',
    'email_sha256',
    'email_md5',
    'name',
    'first_name',
    'last_name',
    'handle.github',
    'external_id.github',
  ],
};
const ctx = {
  run: async () => ({
    graph: { members: [known], visible: new Set(['public']) },
    small: new Set([id]),
  }),
} as unknown as ToolContext;
async function project(name: string, value: unknown) {
  const tool = TOOLS_BY_NAME.get(name);
  if (!tool) throw new Error(name);
  return projectPseudonymous(ctx, tool, value);
}
describe('graph-aware projection', () => {
  it.each(['masked', 'pseudonymous'] as const)(
    'preserves usage errors and scrubs getter hints in %s mode',
    async (mode) => {
      const tool = TOOLS_BY_NAME.get('create_connection');
      if (!tool) throw new Error('Missing create_connection');
      const context = {
        ...ctx,
        adminEnabled: true,
        writeEnabled: true,
        agentChannel: true,
        agentPrivacy: { mode: Promise.resolve(mode) },
      };
      const input = tool.input.parse({ kind: 'github', config: { token: 'example' } });
      const refusal = await invokeTool(tool, context, input).catch(renderError);
      expect(refusal).toMatchObject({
        code: 'USAGE',
        hint: expect.stringContaining('credentials.token'),
      });
      const error = new SecretInConfigError([{ name: 'ada@example.org', env: null }]);
      await expect(
        invokeTool(
          {
            ...tool,
            handler: async () => {
              throw error;
            },
          },
          context,
          input,
        ),
      ).rejects.toMatchObject({
        hint: expect.stringContaining('a***@example.org'),
      });
    },
  );

  it('projects both sides of single and batch skip decisions', async () => {
    const account = { memberId: id, identityId: identity };
    const decision = { decision: 'skip', status: 'skipped', a: account, b: { ...account } };
    const side = {
      memberRef: memberRef(id),
      memberLabel: expect.any(String),
      memberResolvable: known.resolvable,
    };
    expect(await project('resolve_review_item', decision)).toMatchObject({ a: side, b: side });
    expect(await project('resolve_review_items', { decided: [decision] })).toMatchObject({
      decided: [{ a: side, b: side }],
    });
  });

  it.each(['list_sink_deliveries', 'retry_sink_delivery', 'close_sink_erasure', 'send_sink_test'])(
    '%s withholds vendor IDs from pseudonymous admins, including IDs absent from the graph',
    async (name) => {
      const delivery = {
        farId: 'erased@example.org',
        deletion: {
          state: 'awaiting_admin_confirmation',
          userIds: ['erased@example.org', 'unbound-custom-id'],
          vendorStatus: 'unknown',
          confirmation: { userIds: ['erased@example.org', 'unbound-custom-id'] },
        },
      };
      const value =
        name === 'list_sink_deliveries'
          ? { deliveries: [delivery], records: [{ farId: 'erased@example.org' }], total: 1 }
          : name === 'close_sink_erasure'
            ? { delivery }
            : name === 'send_sink_test'
              ? { farId: delivery.farId, properties: { email: delivery.farId } }
              : delivery;
      const definition = TOOLS_BY_NAME.get(name);
      if (!definition) throw new Error(name);
      for (const mode of ['standard', 'masked', 'pseudonymous'] as const) {
        const result = await invokeTool(
          { ...definition, handler: async () => structuredClone(value) } as never,
          {
            ...ctx,
            adminEnabled: true,
            writeEnabled: true,
            agentChannel: true,
            agentPrivacy: { mode: Promise.resolve(mode) },
          },
          {},
        );
        const text = JSON.stringify(result);
        if (mode === 'standard') expect(result).toEqual(value);
        else if (mode === 'masked') {
          expect(text).not.toContain('erased@example.org');
          expect(text).toContain('e***@example.org');
        } else {
          expect(text).not.toContain('example.org');
          expect(text).not.toContain('unbound-custom-id');
          expect(text).not.toContain('farId');
          expect(text).not.toContain('userIds');
        }
      }
    },
  );

  it('withholds the account labels an undone merge returns', async () => {
    const out = await project('unmerge_link', {
      linkId: identity,
      removed: true,
      memberId: id,
      members: [id],
      a: 'generic:9000000178',
      b: 'generic:9000000179',
      auditIds: [],
    });
    expect(JSON.stringify(out)).not.toMatch(/900000017/);
    const explained = await project('explain_link', {
      memberId: id,
      identities: [],
      links: [
        {
          linkId: identity,
          a: identity,
          b: identity,
          aLabel: 'generic:9000000178',
          bLabel: 'generic:9000000179',
          evidence: [],
        },
      ],
    });
    expect(JSON.stringify(explained)).not.toMatch(/900000017/);
  });
  it('retains held candidate counts and timestamps as operational destination data', async () => {
    const held = { count: 12, oldestAt: new Date().toISOString(), keepHours: 72 };
    expect(await project('get_destination', { id: 'destination', held })).toEqual({
      id: 'destination',
      held,
    });
    expect(
      await project('list_destinations', { destinations: [{ id: 'destination', held }] }),
    ).toEqual({ destinations: [{ id: 'destination', held }] });
  });

  it.each(['list_busy_threads', 'get_tone_summary'] as const)(
    'withholds unbound titles from %s only in pseudonymous mode',
    async (name) => {
      const key = name === 'list_busy_threads' ? 'threads' : 'negative_threads';
      const title = 'Discussion with Unbound Person';
      const definition = TOOLS_BY_NAME.get(name);
      if (!definition) throw new Error(name);
      for (const mode of ['standard', 'masked', 'pseudonymous'] as const) {
        const result = await invokeTool(
          { ...definition, handler: async () => ({ [key]: [{ title }] }) } as never,
          {
            ...ctx,
            agentChannel: true,
            agentPrivacy: { mode: Promise.resolve(mode) },
            run: async () => ({ graph: { members: [], visible: new Set() }, small: new Set() }),
          } as unknown as ToolContext,
          {},
        );
        if (mode === 'pseudonymous') {
          expect(JSON.stringify(result)).not.toContain(title);
          if (name === 'get_tone_summary') expect(result).toEqual({ [key]: [{ title: null }] });
        } else expect(result).toEqual({ [key]: [{ title }] });
      }
    },
  );
  it('references members and accounts, withholds identity fields and private custom values', async () => {
    const original = {
      memberId: id,
      name: 'Ada Example',
      handle: 'ada-github',
      profile: { name: 'Ada Example' },
      identities: [
        { identityId: identity, externalId: 'ada-github', label: 'Ada Example', source: 'github' },
      ],
      customFields: [
        { key: 'private', value: 'secret' },
        { key: 'public', value: 'yes' },
      ],
    };
    const result = await project('get_member', original);
    expect(result).toMatchObject({
      memberRef: memberRef(id),
      memberLabel: 'Member aaaa',
      memberResolvable: known.resolvable,
      identities: [{ memberRef: memberRef(id), source: 'github' }],
      customFields: [{ value: null }, { value: 'yes' }],
    });
    expect(JSON.stringify(result)).not.toMatch(/Ada Example|ada-github|ada@example.com|secret/);
    expect(original.name).toBe('Ada Example');
  });
  it('projects gateway previews and resolution audits using the member-prefixed keys', async () => {
    const preview = await project('preview_resolution', {
      references: [
        {
          memberId: id,
          memberRef: memberRef(id),
          memberLabel: 'Member aaaa',
          path: '$/email',
          field: 'email',
          allowed: true,
          available: true,
          reason: null,
        },
      ],
      would_call: true,
      distinct_members: 1,
      reason: null,
    });
    expect(preview).toMatchObject({
      references: [
        {
          memberRef: memberRef(id),
          memberLabel: 'Member aaaa',
          memberResolvable: known.resolvable,
        },
      ],
    });
    const audit = await project('list_resolutions', {
      resolutions: [{ members: [{ memberId: id, fields: ['email'] }] }],
    });
    expect(audit).toMatchObject({ resolutions: [{ members: [{ memberRef: memberRef(id) }] }] });
    expect(JSON.stringify([preview, audit])).not.toMatch(/"(?:ref|label|resolvable)":/);
  });
  it('withholds search-map values even when a custom field is named key or value', async () => {
    expect(
      await project('search_members', {
        members: [
          {
            memberId: id,
            customFields: { key: 'secret-key', value: 'secret-value', public: 'yes' },
          },
        ],
      }),
    ).toMatchObject({ members: [{ customFields: { key: null, value: null, public: 'yes' } }] });
  });
  it('scrubs activity titles, review evidence and notes across the whole result', async () => {
    for (const [tool, value] of [
      [
        'get_event_context',
        {
          untrusted_data: {
            member_id: id,
            note: 'Ada Example uses ada@example.com +44 7700 900123',
          },
        },
      ],
      [
        'list_activity',
        {
          events: [
            {
              memberId: id,
              actorName: 'Ada Example',
              title: 'Ada Example spoke; ada@example.com and outsider@example.net +44 7700 900123',
            },
          ],
        },
      ],
      [
        'get_review_queue',
        {
          items: [
            {
              a: {
                memberId: id,
                name: 'Ada Example',
                handle: 'ada-github',
                emails: ['ada@example.com'],
              },
              b: { memberId: id },
              evidence: ['ADA EXAMPLE has handle ada-github'],
              judgment: { question: 'ada@example.com' },
            },
          ],
        },
      ],
      [
        'list_notes',
        {
          notes: [
            {
              targetId: id,
              targetType: 'member',
              body: 'Ada Example: ada@example.com +44 7700 900123',
            },
          ],
        },
      ],
    ] as const) {
      const result = await project(tool, value);
      expect(JSON.stringify(result)).toContain(memberRef(id));
      expect(JSON.stringify(result)).not.toMatch(
        /Ada Example|ADA EXAMPLE|ada-github|ada@example.com|outsider@example.net|7700 900123/,
      );
    }
  });
  it('treats text a source reported off a URL as text, not as a source name', async () => {
    const reported = { adNetwork: 'google', source: 'ada example', campaign: 'for Ada Example' };
    const member = (await project('get_member', {
      memberId: id,
      firstCameVia: { occurredAt: '2026-10-02T09:00:00Z', source: 'luma', reported },
    })) as { firstCameVia: { source: string; reported: Record<string, string> } };
    expect(member.firstCameVia.source).toBe('luma');
    expect(member.firstCameVia.reported.adNetwork).toBe('google');
    expect(JSON.stringify(member.firstCameVia)).not.toMatch(/ada example/i);
    const activity = await project('list_activity', {
      events: [{ id: identity, memberId: id, source: 'luma', reportedSource: reported }],
    });
    expect(JSON.stringify(activity)).not.toMatch(/ada example/i);
    const why = await project('explain_attribution', {
      id: identity,
      memberId: id,
      reported: { utmSource: 'Ada Example', utmMedium: 'email' },
    });
    expect(JSON.stringify(why)).not.toMatch(/ada example/i);
    // A report has no member to scrub against, so only the network and the counts stay.
    expect(
      await project('get_attribution_report', {
        reported: [{ ...reported, conversions: 3, sources: [{ source: 'luma', conversions: 3 }] }],
      }),
    ).toEqual({
      reported: [
        {
          adNetwork: 'google',
          source: null,
          campaign: null,
          conversions: 3,
          sources: [{ source: 'luma', conversions: 3 }],
        },
      ],
    });
  });

  it('withholds small organisation identities and retains larger ones', async () => {
    const large = 'cccc0000-0000-4000-8000-000000000001';
    expect(
      await project('list_organisations', {
        organisations: [
          { id, name: 'Personal', key: 'personal.test', domain: 'personal.test' },
          { id: large, name: 'Large Company', key: 'large.test' },
        ],
      }),
    ).toEqual({ organisations: [{ id }, { id: large, name: 'Large Company', key: 'large.test' }] });
  });
  it('uses bounded references and whole-word case-insensitive matching', () => {
    expect(MEMBER_REFERENCE_RE.test(memberRef(id))).toBe(true);
    expect(MEMBER_REFERENCE_RE.test(`{{datum:${id}.email}}`)).toBe(true);
    expect(MEMBER_REFERENCE_RE.test(`{{datum:${id}.password}}`)).toBe(false);
    const scrub = agentTextScrubber([known]);
    expect(scrub('ADA EXAMPLE and ada-github')).toBe(`${memberRef(id)} and ${memberRef(id)}`);
    expect(scrub('éAda Exampleé')).toBe('éAda Exampleé');
    expect(scrub(`Xada-githubX ${memberRef(id)}`)).toBe(`Xada-githubX ${memberRef(id)}`);
  });
  it('replaces UUID-shaped external ids in prose while preserving generated references', () => {
    const scrub = agentTextScrubber([{ ...known, values: [identity] }]);
    expect(scrub(`Account ${identity}; ${memberRef(id)}`)).toBe(
      `Account ${memberRef(id)}; ${memberRef(id)}`,
    );
  });
  it('masks phones without consuming dates, timestamps, UUIDs, versions or short numbers', () => {
    for (const number of ['+44 7700 900123', '(415) 555-1234', '415-555-1234'])
      expect(maskPhonesIn(number)).toBe('[phone withheld]');
    for (const value of [
      '2026-11-18',
      '2026-11-18T12:34:56.123Z',
      id,
      '1.2026.1234',
      '42',
      '123456',
    ])
      expect(maskPhonesIn(value)).toBe(value);
  });
});

describe('privacy SQL array parameters', () => {
  const dialect = new PgDialect();
  it.each([{ ids: [] }, { ids: [id] }, { ids: [id, identity] }])(
    'binds member and identity arrays as single parameters: $ids',
    async ({ ids }) => {
      const queries: ReturnType<PgDialect['sqlToQuery']>[] = [];
      const tx = {
        execute: async (query: SQL) => {
          queries.push(dialect.sqlToQuery(query));
          return { rows: [] };
        },
      } as unknown as TenantTx;
      await expect(agentGraph(tx, ids, ids)).resolves.toEqual({ members: [], visible: new Set() });
      expect(queries[0]?.sql).toContain('any($1::uuid[])');
      expect(queries[0]?.sql).toContain('any($2::uuid[])');
      expect(queries[0]?.params).toEqual([ids, ids, '[]']);
    },
  );
  it.each([
    { refs: ['vanity.example'], ids: [] },
    { refs: [id, identity], ids: [id, identity] },
  ])('binds organisation ids and keys as arrays: $refs', async ({ refs, ids }) => {
    const stop = new Error('query captured');
    let query: ReturnType<PgDialect['sqlToQuery']> | undefined;
    const tx = {
      execute: async (statement: SQL) => {
        query = dialect.sqlToQuery(statement);
        throw stop;
      },
    } as unknown as TenantTx;
    await expect(personalOrganisationReferences(tx, refs)).rejects.toBe(stop);
    expect(query?.sql).toContain('any($1::uuid[])');
    expect(query?.sql).toContain('any($2::text[])');
    expect(query?.params).toEqual([ids, refs]);
  });
});

describe('projection never collides with or corrupts what it does not own', () => {
  const at = '2026-11-18T12:34:56.000Z';
  const event = (extra: Record<string, unknown> = {}) => ({
    id: 'activity-1',
    memberId: id,
    identityId: identity,
    actor: 'github:ada-github',
    source: 'github',
    type: 'issue_opened',
    occurredAt: at,
    ref: 'https://forum.example/t/42',
    tags: ['champion'],
    tone: null,
    toneCalibrated: false,
    ...extra,
  });
  const awkward = {
    ...known,
    // A numeric external id, handles equal to a source, an enum and a tag, a one-word name.
    values: ['2026', 'github', 'member', 'champion', 'Ada Example', 'ada-github'],
    nameTokens: ['Sam'],
  };
  const awkwardCtx = {
    run: async () => ({ graph: { members: [awkward], visible: new Set() }, small: new Set() }),
  } as unknown as ToolContext;
  const projectWith = async (name: string, value: unknown) => {
    const tool = TOOLS_BY_NAME.get(name);
    if (!tool) throw new Error(name);
    return projectPseudonymous(awkwardCtx, tool, value);
  };
  it('adds memberRef beside an activity’s own ref, never over it', async () => {
    const result = (await projectWith('list_activity', { events: [event()], limit: 1 })) as {
      events: Record<string, unknown>[];
    };
    expect(result.events[0]).toMatchObject({
      ref: 'https://forum.example/t/42',
      memberRef: memberRef(id),
      memberLabel: 'Member aaaa',
    });
    expect(TOOLS_BY_NAME.get('list_activity')?.output.safeParse(result).success).toBe(true);
  });
  it('keeps timestamps, sources, enums and tags intact when handles collide with them', async () => {
    const result = (await projectWith('list_activity', {
      events: [event({ title: 'Sam Smith asks about github in 2026' })],
      limit: 1,
    })) as { events: Record<string, unknown>[] };
    const [projected] = result.events;
    expect(projected).toMatchObject({
      occurredAt: at,
      source: 'github',
      type: 'issue_opened',
      tags: ['champion'],
    });
    // A one-word name never becomes this member's reference in somebody else's title.
    expect(projected?.title).toBe(`[name withheld] Smith asks about ${memberRef(id)} in 2026`);
    expect(TOOLS_BY_NAME.get('list_activity')?.output.safeParse(result).success).toBe(true);
  });
  it('does not rewrite a note’s targetType when a handle is "member"', async () => {
    const result = await projectWith('list_notes', {
      notes: [{ id: 'n', targetType: 'member', targetId: id, body: 'hello', mentions: [] }],
    });
    expect(result).toMatchObject({ notes: [{ targetType: 'member', memberRef: memberRef(id) }] });
  });
  it('replaces clearly personal values outside annotated text, but not common words', async () => {
    const result = (await projectWith('list_activity', {
      events: [event({ ref: 'https://github.com/ada-github/widgets', threadRef: 'member' })],
      limit: 1,
    })) as { events: Record<string, unknown>[] };
    expect(result.events[0]).toMatchObject({
      ref: `https://github.com/${memberRef(id)}/widgets`,
      threadRef: 'member',
    });
  });
});

describe('agent invocation in masked mode', () => {
  const ctxFor = (mode: 'masked' | 'pseudonymous') =>
    ({
      workspaceId: 'test',
      actor: { type: 'api' },
      writeEnabled: true,
      adminEnabled: true,
      agentChannel: true,
      agentPrivacy: { mode: Promise.resolve(mode) },
      run: async () => {
        throw new Error('no database in this test');
      },
    }) as unknown as ToolContext;
  const tool = (handler: () => Promise<unknown>) => {
    const definition = TOOLS_BY_NAME.get('list_events');
    if (!definition) throw new Error('list_events');
    return { ...definition, handler } as never;
  };
  it('masks every address in a result, nested payloads and keys included', async () => {
    const result = await invokeTool(
      tool(async () => ({ events: [{ payload: { 'ada@example.com': 'ada@example.com' } }] })),
      ctxFor('masked'),
      {},
    );
    expect(JSON.stringify(result)).not.toContain('ada@example.com');
    expect(JSON.stringify(result)).toContain('a***@example.com');
  });
  it('masks addresses in opaque keys and protected metadata in pseudonymous mode', async () => {
    const result = await invokeTool(
      tool(async () => ({
        events: [{ payload: { 'ada@example.com': { tags: ['ada@example.com'] } } }],
      })),
      ctxFor('pseudonymous'),
      {},
    );
    expect(JSON.stringify(result)).toContain('a***@example.com');
    expect(JSON.stringify(result)).not.toContain('ada@example.com');
  });
  it('masks addresses in error messages', async () => {
    await expect(
      invokeTool(
        tool(async () => {
          throw new Error('no member with ada@example.com');
        }),
        ctxFor('masked'),
        {},
      ),
    ).rejects.toThrow('no member with a***@example.com');
  });
  it('scrubs a writable own hint even when it is non-configurable', async () => {
    const error = Object.defineProperty(new Error(), 'hint', {
      value: 'ada@example.com',
      writable: true,
    });
    await expect(
      invokeTool(
        tool(async () => {
          throw error;
        }),
        ctxFor('masked'),
        {},
      ),
    ).rejects.toBe(error);
    expect(error).toHaveProperty('hint', 'a***@example.com');
  });
});

it('withholds DM destination labels even without a matching graph member', async () => {
  const dm = {
    userId: 'U_RECIPIENT',
    destinationName: 'Private Recipient',
    channelName: 'Private Recipient',
  };
  const channel = { destinationName: '#support', channelName: 'support' };
  expect(await project('list_routing_deliveries', { deliveries: [dm, channel] })).toEqual({
    deliveries: [{ userId: 'U_RECIPIENT' }, channel],
  });
  expect(dm.destinationName).toBe('Private Recipient');
});
