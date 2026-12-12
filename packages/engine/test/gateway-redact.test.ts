import type { TenantTx } from '@ocmgr/db';
import { actionMappingById, invokeGatewayPieceAction } from '@ocmgr/pieces-host';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import {
  gatewayEmailMembers,
  injectedScrubber,
  redactGatewayResult,
} from '../src/gateway-redact.js';
import { findReferences, referenceReplacementKey } from '../src/gateway-resolve.js';
import { gatewayErrorText, replaceGatewayArguments } from '../src/gateway-transport.js';

const id = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const ref = (field: string) => `{{datum:${id}.${field}}}`;
describe('gateway response redaction', () => {
  it('redacts injected values longest first, case folded, with word boundaries for names/handles', async () => {
    const result = await redactGatewayResult(
      {
        content: [
          {
            type: 'text',
            text: 'ADA LOVELACE, Ada; ada@example.com; prefixABCDEFsuffix; catada ada AdaX ЖAda AdaЖ',
          },
        ],
      },
      [
        { memberId: id, field: 'first_name', value: 'Ada' },
        { memberId: id, field: 'name', value: 'Ada Lovelace' },
        { memberId: id, field: 'email', value: 'ADA@example.com' },
        { memberId: id, field: 'email_sha256', value: 'abcdef' },
        { memberId: id, field: 'handle.github', value: 'ada' },
      ],
      async () => new Map(),
    );
    expect(result.content[0]?.text).toBe(
      `${ref('name')}, ${ref('first_name')}; ${ref('email')}; prefix${ref('email_sha256')}suffix; catada ${ref('first_name')} AdaX ЖAda AdaЖ`,
    );
  });
  it('looks up graph emails once for every text surface then masks unknown email and phone strings', async () => {
    const lookup = vi.fn(
      async (_keys: readonly string[]) => new Map([['known@example.com', other]]),
    );
    const result = await redactGatewayResult(
      {
        content: [
          { type: 'text', text: 'Known@Example.com, unknown@example.net, +44 20 7946 0958' },
          { type: 'resource', resource: { uri: 'https://example.com', text: 'known@example.com' } },
        ],
        structuredContent: { address: 'known@example.com', 'unknown@example.net': '212-555-1212' },
      },
      [],
      lookup,
    );
    expect(lookup).toHaveBeenCalledOnce();
    expect(lookup.mock.calls[0]?.[0]).toEqual(['known@example.com', 'unknown@example.net']);
    expect(JSON.stringify(result)).not.toMatch(
      /Known@Example|known@example|unknown@example|7946|555/,
    );
    expect(JSON.stringify(result)).toContain(`{{datum:${other}.email}}`);
    expect(JSON.stringify(result)).toContain('u***@example.net');
    expect(JSON.stringify(result)).toContain('[phone withheld]');
  });
  it('withholds images/audio/resource blobs including upstream error results', async () => {
    const result = await redactGatewayResult(
      {
        isError: true,
        content: [
          { type: 'image', data: 'secret', mimeType: 'image/png' },
          { type: 'audio', data: 'secret', mimeType: 'audio/wav' },
          { type: 'resource', resource: { uri: 'secret', blob: 'secret' } },
        ],
      },
      [],
      async () => new Map(),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toHaveLength(3);
    expect(JSON.stringify(result)).not.toContain('secret');
    expect(result.content.every((block) => block.type === 'text')).toBe(true);
  });
  it('retains each URL parameter through injected, graph and ephemeral replacements', async () => {
    const token = '{{datum:x_AbCdEf0123456789_-AbCdEf01}}';
    const text =
      'https://portal.example/members/injected@example.org?to=known@example.org&cc=help=duty@example.org';
    const result = await redactGatewayResult(
      { content: [{ type: 'text', text }] },
      [{ memberId: id, field: 'email', value: 'injected@example.org' }],
      async (keys) => {
        expect(keys).toEqual(['known@example.org', 'help=duty@example.org']);
        return new Map([['known@example.org', other]]);
      },
      async (values) => {
        expect(values).toEqual([{ kind: 'email', value: 'help=duty@example.org' }]);
        return new Map([['email:help=duty@example.org', token]]);
      },
    );
    expect(result.content[0]?.text).toBe(
      `https://portal.example/members/${ref('email')}?to={{datum:${other}.email}}&cc=${token}`,
    );
  });
  it('redacts percent-encoded personal data in upstream URLs before returning it', async () => {
    const ephemeral = '{{datum:x_AbCdEf0123456789_-AbCdEf01}}';
    const url = new URL('https://vendor.example/contact/Ada%20Lovelace');
    url.searchParams.set('name', 'Ada Lovelace');
    url.searchParams.set('known', 'known@example.org');
    url.searchParams.set('unknown', 'new@example.org');
    url.searchParams.set('phone', '+442079460958');
    url.searchParams.set('literal', 'one&two=three');
    const result = await redactGatewayResult(
      { content: [{ type: 'resource_link', uri: url.href, name: 'Contact' }] },
      [{ memberId: id, field: 'name', value: 'Ada Lovelace' }],
      async (keys) => {
        expect(keys).toEqual(['known@example.org', 'new@example.org']);
        return new Map([['known@example.org', other]]);
      },
      async (values) => new Map(values.map((v) => [`${v.kind}:${v.value}`, ephemeral])),
    );
    const redacted = new URL(result.content[0]?.uri ?? '');
    expect(decodeURIComponent(redacted.pathname)).toBe(`/contact/${ref('name')}`);
    expect(redacted.searchParams.get('name')).toBe(ref('name'));
    expect(redacted.searchParams.get('known')).toBe(`{{datum:${other}.email}}`);
    expect(redacted.searchParams.get('unknown')).toBe(ephemeral);
    expect(redacted.searchParams.get('phone')).toBe(ephemeral);
    expect(redacted.searchParams.get('literal')).toBe('one&two=three');
    expect([...redacted.searchParams.keys()]).toEqual([
      'name',
      'known',
      'unknown',
      'phone',
      'literal',
    ]);
  });

  it('decodes before matching names and graph emails, retaining encoding layers', async () => {
    const token = '{{datum:x_AbCdEf0123456789_-AbCdEf01}}';
    const encoded = (value: string) => encodeURIComponent(encodeURIComponent(value));
    const result = await redactGatewayResult(
      {
        url: `https://vendor.example/Ada%58/Ada%20Lovelace?known=kn%6Fwn@example.org&double=${encoded('known@example.org')}&unknown=${encoded('new@example.org')}&phone=${encoded('+442079460958')}&literal=one%2526two%253Dthree`,
      },
      [
        { memberId: id, field: 'first_name', value: 'Ada' },
        { memberId: id, field: 'name', value: 'Ada Lovelace' },
      ],
      async (keys) => {
        expect(keys).toEqual(['known@example.org', 'new@example.org']);
        return new Map([['known@example.org', other]]);
      },
      async (values) => {
        expect(values).toEqual([
          { kind: 'email', value: 'new@example.org' },
          { kind: 'phone', value: '+442079460958' },
        ]);
        return new Map(values.map((value) => [`${value.kind}:${value.value}`, token]));
      },
    );
    expect(result.url).toBe(
      `https://vendor.example/Ada%58/${encodeURIComponent(ref('name'))}?known=${encodeURIComponent(`{{datum:${other}.email}}`)}&double=${encoded(`{{datum:${other}.email}}`)}&unknown=${encoded(token)}&phone=${encoded(token)}&literal=one%2526two%253Dthree`,
    );
  });

  it('keeps URL quoting and prose brackets outside re-encoded components', async () => {
    const url = 'https://vendor.example/?name=Ada%20Lovelace';
    const result = await redactGatewayResult(
      {
        text: `'${url}' [${url}] (${url}) <${url}>`,
        fragment: 'https://vendor.example/#Ada+Lovelace',
      },
      [{ memberId: id, field: 'name', value: 'Ada Lovelace' }],
      async () => new Map(),
    );
    const redacted = `https://vendor.example/?name=${encodeURIComponent(ref('name'))}`;
    expect(result.text).toBe(`'${redacted}' [${redacted}] (${redacted}) <${redacted}>`);
    expect(result.fragment).toBe('https://vendor.example/#Ada+Lovelace');
  });

  it('handles malformed Unicode in a vendor URL while preserving adjacent components', async () => {
    const result = await redactGatewayResult(
      { url: 'https://vendor.example/?name=%FF%41%64%61&tag=ok&note=Ada%20\uD800' },
      [{ memberId: id, field: 'name', value: 'Ada' }],
      async () => new Map(),
    );
    const params = new URL(result.url).searchParams;
    expect(params.get('name')).toBe(`�${ref('name')}`);
    expect(params.get('tag')).toBe('ok');
    expect(params.get('note')).toBe(`${ref('name')} �`);
  });

  it('retains whole injected URL redaction beside encoded links', async () => {
    const profile = 'https://vendor.example/people/Ada%20Lovelace';
    const result = await redactGatewayResult(
      { text: `${profile} https://vendor.example/?known=known%40example.org%ZZ` },
      [{ memberId: id, field: 'custom.profile', value: profile }],
      async (keys) => {
        expect(keys).toEqual(['known@example.org']);
        return new Map([['known@example.org', other]]);
      },
    );
    expect(result.text).toBe(
      `${ref('custom.profile')} https://vendor.example/?known=${encodeURIComponent(`{{datum:${other}.email}}%ZZ`)}`,
    );
  });

  it('preserves MCP discriminator keys while redacting the same words in structured JSON', async () => {
    const result = await redactGatewayResult(
      { content: [{ type: 'text', text: 'text' }], structuredContent: { type: 'text' } },
      [{ memberId: id, field: 'custom.word', value: 'text' }],
      async () => new Map(),
    );
    expect(result).toEqual({
      content: [{ type: 'text', text: ref('custom.word') }],
      structuredContent: { type: ref('custom.word') },
    });
  });
  it('withholds a shared echo and scrubs vendor extension keys on MCP content and resources', async () => {
    const result = await redactGatewayResult(
      {
        content: [
          {
            type: 'resource',
            'private@example.test': 'Sam Smith',
            resource: { uri: 'test:resource', 'extra@example.test': 'Sam Smith' },
          },
        ],
      },
      [id, other].map((memberId) => ({ memberId, field: 'name', value: 'Sam Smith' })),
      async () => new Map(),
    );
    expect(result.content[0]).toEqual({
      type: 'resource',
      'p***@example.test': '[value withheld]',
      resource: { uri: 'test:resource', 'e***@example.test': '[value withheld]' },
    });
  });
  it('binds graph-email candidates as one PostgreSQL array in one query', async () => {
    const execute = vi.fn(async (query) => {
      const compiled = new PgDialect().sqlToQuery(query);
      expect(compiled.sql).toContain('any($1::text[])');
      expect(compiled.params[0]).toEqual(['one@example.com', 'two@example.com']);
      return { rows: [] };
    });
    await gatewayEmailMembers({ execute } as unknown as TenantTx, [
      'one@example.com',
      'two@example.com',
    ]);
    expect(execute).toHaveBeenCalledOnce();
  });
  it('never exposes upstream exception messages and rewrites escaped paths without touching keys', () => {
    expect(gatewayErrorText(new Error('private@example.com'))).not.toContain('private@example.com');
    expect(
      replaceGatewayArguments({ 'a/b': ['reference'] }, new Map([['$/a~1b/0', 'resolved']])),
    ).toEqual({ 'a/b': ['resolved'] });
  });
});

it('turns unknown response substrings into ephemeral refs after reversing embedded injections', async () => {
  const token = '{{datum:x_AbCdEf0123456789_-AbCdEf01}}';
  const result = await redactGatewayResult(
    { content: [{ type: 'text', text: 'Hi Ada, contact new@example.test or +44 20 1234 5678' }] },
    [{ memberId: '11111111-1111-4111-8111-111111111111', field: 'first_name', value: 'Ada' }],
    async () => new Map(),
    async (values) => {
      expect(values).toEqual([
        { kind: 'email', value: 'new@example.test' },
        { kind: 'phone', value: '+44 20 1234 5678' },
      ]);
      return new Map(values.map((v) => [`${v.kind}:${v.value}`, token]));
    },
  );
  expect(JSON.stringify(result)).toContain(
    'Hi {{datum:11111111-1111-4111-8111-111111111111.first_name}}',
  );
  expect(JSON.stringify(result)).not.toContain('new@example.test');
  expect(JSON.stringify(result)).toContain(token);
});

it('reverses an embedded name even when adjacent to literal letters', () => {
  expect(
    injectedScrubber([
      {
        memberId: '11111111-1111-4111-8111-111111111111',
        field: 'first_name',
        value: 'Ada',
        embedded: true,
      },
    ])('HiAda!'),
  ).toBe('Hi{{datum:11111111-1111-4111-8111-111111111111.first_name}}!');
});

it('substitutes multiple embedded references by original positions without changing literal text', () => {
  const args = { text: `Hi${ref('first_name')} & ${ref('last_name')}!` };
  const references = findReferences(args, true);
  const replacements = new Map(
    references.map((r) => [
      referenceReplacementKey(r),
      r.field === 'first_name' ? 'Ada' : 'Lovelace',
    ]),
  );
  expect(replaceGatewayArguments(args, replacements)).toEqual({ text: 'HiAda & Lovelace!' });
});

// Closed piece metadata distinguishes a HubSpot refusal from a starved
// piece child; bodies and stderr never cross this boundary.
it('names the piece failure without exposing the vendor body or stderr', async () => {
  const mapping = actionMappingById('hubspot-contacts');
  const action = mapping.actions[0];
  if (!action) throw new Error('Missing action');
  const ctx = {
    connectionId: 'test',
    ingestRunId: 'test',
    config: { enabled: true },
    credentials: { access_token: 'fixture-only' },
    now: () => new Date().toISOString(),
  };
  const failure = (outcome: unknown) =>
    invokeGatewayPieceAction(mapping.id, action, action.props, ctx, {
      invoke: async () => outcome as never,
    }).then(
      () => {
        throw new Error('expected a failure');
      },
      (error: unknown) => gatewayErrorText(error),
    );
  const body = { message: 'Contact already exists: private@example.com' };
  expect(await failure({ ok: true, result: { status: 409, body }, store: {} })).toBe(
    'UPSTREAM: Piece action failed (HTTP 409).',
  );
  expect(
    await failure({ ok: false, error: 'http', httpStatus: 403, detail: 'private@example.com' }),
  ).toBe('UPSTREAM: Piece action failed (HTTP 403).');
  const timeout = await failure({ ok: false, error: 'timeout', detail: 'private@example.com' });
  expect(timeout).toBe('UPSTREAM: Piece action failed (timeout).');
  expect(await failure({ ok: false, error: 'capacity' })).toBe(
    'UPSTREAM: Piece runner is busy; retry shortly.',
  );
});

it('bounds the complete serialized expansion including literals and JSON escaping', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const ref = `{{datum:${id}.name}}`;
  const args = { text: `${ref} ${ref}`, literal: 'x'.repeat(700000) };
  const refs = findReferences(args, true);
  const replacements = new Map(
    refs.map((ref) => [referenceReplacementKey(ref), 'é\n'.repeat(50000)]),
  );
  expect(() => replaceGatewayArguments(args, replacements)).toThrow(
    'Resolved gateway arguments exceed 1 MiB',
  );
  const small = new Map(refs.map((ref) => [referenceReplacementKey(ref), 'é\n']));
  expect(replaceGatewayArguments(args, small)).toEqual({ text: 'é\n é\n', literal: args.literal });
});

it('bounds repeated whole-value expansion before constructing the argument tree', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const args = Array.from({ length: 100 }, () => `{{datum:${id}.name}}`);
  const replacements = new Map(
    findReferences(args).map((ref) => [referenceReplacementKey(ref), 'x'.repeat(11000)]),
  );
  expect(() => replaceGatewayArguments(args, replacements)).toThrow(
    'Resolved gateway arguments exceed 1 MiB',
  );
});

it('redacts an injected value a vendor echoes inside JSON-encoded text', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const name = 'Robert "Bob" Tables\\Jr';
  const note = 'Line one\nLine two';
  // Piece actions and many MCP servers return JSON.stringify(result) as a text block.
  const result = await redactGatewayResult(
    {
      content: [{ type: 'text', text: JSON.stringify({ name, note, other: 'kept' }) }],
    },
    [
      { memberId: id, field: 'name', value: name },
      { memberId: id, field: 'custom.note', value: note },
    ],
    async () => new Map(),
  );
  const text = result.content[0]?.text ?? '';
  expect(text).not.toContain('Bob');
  expect(text).not.toContain('Line two');
  expect(JSON.parse(text)).toEqual({
    name: `{{datum:${id}.name}}`,
    note: `{{datum:${id}.custom.note}}`,
    other: 'kept',
  });
});

describe('JSON-escaped injected values', () => {
  it.each([
    ['José', String.raw`Jos\u00e9`],
    ['José', String.raw`Jos\u00E9`],
    ['東京', String.raw`\u6771\u4eac`],
    ['A😀B', String.raw`A\ud83d\ude00B`],
    ['A😀B', String.raw`A\uD83D\uDE00B`],
    ['a/b', String.raw`a\/b`],
    ['José/😀', String.raw`José\/😀`],
    ['José/😀', String.raw`Jos\u00e9/\ud83d\ude00`],
    ['José/😀', String.raw`Jos\u00e9\/\ud83d\ude00`],
    ['José/"Jr"\\\n', String.raw`Jos\u00e9\/\"Jr\"\\\n`],
    ['A\u007fB', String.raw`A\u007fB`],
    ['A\ud800B', String.raw`A\ud800B`],
  ])('redacts %j encoded as %s on every text surface', async (value, encoded) => {
    const json = `{"${encoded}":"${encoded}","kept":true}`;
    const result = await redactGatewayResult(
      {
        content: [{ type: 'text', text: json }],
        structuredContent: { [encoded]: encoded },
        _meta: { echo: encoded },
      },
      [{ memberId: id, field: 'name', value }],
      async () => new Map(),
    );
    expect(JSON.parse(result.content[0]?.text ?? '')).toEqual({
      [ref('name')]: ref('name'),
      kept: true,
    });
    expect(result.structuredContent).toEqual({ [ref('name')]: ref('name') });
    expect(result._meta.echo).toBe(ref('name'));
  });

  it('retains word boundaries, longest matches and existing references', () => {
    const scrub = injectedScrubber([
      { memberId: id, field: 'first_name', value: 'José' },
      { memberId: id, field: 'name', value: 'José/😀' },
    ]);
    expect(scrub(String.raw`Jos\u00e9\/\ud83d\ude00, Jos\u00e9; xJos\u00e9 Jos\u00e9x`)).toBe(
      `${ref('name')}, ${ref('first_name')}; xJos\\u00e9 Jos\\u00e9x`,
    );
    expect(scrub(ref('name'))).toBe(ref('name'));
  });

  it.each([false, true])('preserves ambiguity on alias collisions (reversed: %s)', (reverse) => {
    const injected = [
      { memberId: id, field: 'name', value: String.raw`A\"B` },
      { memberId: id, field: 'name', value: 'A"B' },
      { memberId: other, field: 'name', value: 'A"B' },
    ];
    const scrub = injectedScrubber(reverse ? injected.reverse() : injected);
    expect(scrub(String.raw`A\"B`)).toBe('[value withheld]');
  });

  it.each([false, true])(
    'preserves embedded matching on alias collisions (reversed: %s)',
    (reverse) => {
      const injected = [
        { memberId: id, field: 'name', value: String.raw`A\"B` },
        { memberId: id, field: 'name', value: 'A"B', embedded: true },
      ];
      const scrub = injectedScrubber(reverse ? injected.reverse() : injected);
      expect(scrub(String.raw`prefixA\"Bsuffix`)).toBe(`prefix${ref('name')}suffix`);
    },
  );

  it('preserves substring matching when a JSON alias also names a custom field', () => {
    const scrub = injectedScrubber([
      { memberId: id, field: 'name', value: String.raw`A\"B` },
      { memberId: other, field: 'custom.label', value: 'A"B' },
    ]);
    expect(scrub(String.raw`prefixA\"Bsuffix`)).toBe('prefix[value withheld]suffix');
  });

  it('preserves every injected case spelling and ambiguity in ASCII aliases', () => {
    const injected = [
      { memberId: id, field: 'name', value: 'José' },
      { memberId: other, field: 'name', value: 'JOSÉ' },
    ];
    expect(injectedScrubber(injected)(String.raw`Jos\u00e9 JOS\u00c9`)).toBe(
      '[value withheld] [value withheld]',
    );
  });

  it('preserves ephemeral tokens and withholds colliding token aliases', () => {
    const token = 'AbCdEf0123456789_-AbCdEf01';
    const injected = [{ token, field: 'name', value: 'José/😀', embedded: true }];
    expect(injectedScrubber(injected)(String.raw`HiJos\u00e9\/\ud83d\ude00!`)).toBe(
      `Hi{{datum:x_${token}}}!`,
    );
    expect(
      injectedScrubber([
        ...injected,
        { ...injected[0], token: 'other', field: 'name', value: 'José/😀' },
      ])(String.raw`Jos\u00e9\/\ud83d\ude00`),
    ).toBe('[value withheld]');
  });

  it('handles many escapable characters without expanding combinations or re-escaping aliases', () => {
    const value = 'é/😀\\"\n'.repeat(64);
    const json = String.raw`é/😀\\\"\n`.repeat(64);
    const ascii = String.raw`\u00e9/\ud83d\ude00\\\"\n`.repeat(64);
    const scrub = injectedScrubber([{ memberId: id, field: 'custom.note', value }]);
    for (const echo of [
      value,
      json,
      ascii,
      json.replaceAll('/', '\\/'),
      ascii.replaceAll('/', '\\/'),
    ]) {
      expect(scrub(echo)).toBe(ref('custom.note'));
    }
  });
});
