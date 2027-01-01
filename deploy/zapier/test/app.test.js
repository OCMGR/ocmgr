const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createAppTester } = require('zapier-platform-core');
const { validateApp } = require('zapier-platform-core/src/tools/schema');
const app = require('../index');
const { request, triggers, creates, searches } = require('../operations');
class ZapError extends Error {
  constructor(message, code, status) {
    super(message);
    this.code = code;
    this.status = status;
  }
}
test('Get Contact reads community activity without restricting the search to staff', async () => {
  const z = client((input) => {
    if (input.url.endsWith('/v1/activity')) {
      assert.equal(input.params.team, undefined);
      return { status: 200, data: { events: [{ occurredAt: '2026-09-01T10:00:00Z' }] } };
    }
    return { status: 200, data: { memberId: 'member-1', profile: {}, activityCount: 1 } };
  });
  const result = await searches.get_contact.operation.perform(z, {
    ...bundle,
    inputData: { memberId: MEMBER },
  });
  assert.equal(result[0].last_active, '2026-09-01T10:00:00Z');
});
const bundle = {
  authData: { baseUrl: 'https://community.example.com', apiKey: 'test-api-key' },
  inputData: {},
};
const MEMBER = '00000000-0000-4000-8000-000000000001';
test('Get Contact distinguishes numeric GitHub logins from legacy account IDs', async () => {
  for (const [xref, expected] of [
    [['github:123', 'github-login:0042'], '0042'],
    ['github-login:42', '42'],
    ['github:123', undefined],
    [['github:123', 'github:ada'], 'ada'],
  ]) {
    const z = client(({ url }) =>
      url.endsWith('/v1/activity')
        ? { status: 200, data: { events: [] } }
        : { status: 200, data: { memberId: MEMBER, profile: { xref } } },
    );
    const [found] = await searches.get_contact.operation.perform(z, {
      ...bundle,
      inputData: { memberId: MEMBER },
    });
    assert.equal(found.github, expected);
  }
});
class HaltedError extends Error {
  name = 'HaltedError';
}
function client(response) {
  return {
    errors: { Error: ZapError, ThrottledError: ZapError, HaltedError },
    request: async (input) => (typeof response === 'function' ? response(input) : response),
  };
}
test('official SDK validates the app and all actions, trigger and search', () => {
  const errors = validateApp(app);
  assert.equal(errors.length, 0, JSON.stringify(errors));
  assert.equal(Object.keys(app.creates).length, 10);
  assert.equal(Object.keys(app.searches).length, 1);
  assert.equal(app.triggers.new_datum_event.operation.type, 'hook');
  assert.equal(Object.values(app.triggers).filter((t) => t.display.hidden).length, 4);
});
test('SDK executes the real auth operation and rejects an unsafe origin', async () => {
  const tester = createAppTester(app);
  await assert.rejects(
    tester(app.authentication.test, {
      ...bundle,
      authData: { ...bundle.authData, baseUrl: 'http://localhost' },
    }),
    /public HTTPS/,
  );
});
test('rejects invalid origins before sending credentials', async () => {
  for (const baseUrl of [
    'http://test.com',
    'https://user:password@test.com',
    'https://test.com/path',
    'https://test.com/?key=x',
    'https://localhost',
    'https://127.0.0.1',
  ]) {
    await assert.rejects(
      request(
        client(() => assert.fail('unexpected network')),
        { ...bundle, authData: { ...bundle.authData, baseUrl } },
        '/v1/tags',
      ),
      { code: 'InvalidHost' },
    );
  }
});
test('auth is server-side and requests forbid credential-bearing redirects', async () => {
  const result = await request(
    client((input) => {
      assert.equal(input.headers.Authorization, 'Bearer test-api-key');
      assert.equal(input.url, 'https://community.example.com/v1/tags');
      assert.equal(input.redirect, 'error');
      return { status: 200, data: { tags: [] } };
    }),
    bundle,
    '/v1/tags',
  );
  assert.deepEqual(result, { tags: [] });
});
test('reports permission failures and retryable throttles', async () => {
  for (const status of [401, 403])
    await assert.rejects(request(client({ status, data: {} }), bundle, '/v1/tags'), {
      code: 'AuthenticationError',
    });
  assert.equal(
    await request(client({ status: 404 }), bundle, '/v1/missing', { notFound: true }),
    null,
  );
});
test('an erased contact halts the run instead of erroring it; other conflicts still error', async () => {
  // ADR 0016: erasure is permanent, so Autoreplay can only get the same 409,
  // and errored runs are what switch a Zap off.
  const erased =
    'member 00000000-0000-4000-8000-000000000001 was erased on 2026-09-25T10:00:00.000Z; erasure is permanent';
  const v1 = {
    status: 409,
    data: { error: { code: 'CONFLICT', message: erased, details: { erasedMemberId: MEMBER } } },
  };
  const compat = { status: 409, data: { reason: 'error', message: erased, docs: 'https://x' } };
  for (const response of [v1, compat])
    await assert.rejects(request(client(response), bundle, '/v1/notes', { method: 'POST' }), {
      name: 'HaltedError',
      message: erased,
    });
  // /community/v1's structured marker is enough on its own, whatever the
  // sentence says.
  const reworded = 'This contact was erased and cannot be written to.';
  await assert.rejects(
    request(
      client({
        status: 409,
        data: {
          reason: 'error',
          message: reworded,
          docs: 'https://x',
          details: { erasedMemberId: MEMBER, erasedAt: '2026-09-25T10:00:00.000Z' },
        },
      }),
      bundle,
      '/community/v1/source/1/user',
      { method: 'POST' },
    ),
    { name: 'HaltedError', message: reworded },
  );
  // The sentence, not Common Room's closed `reason`, reaches the Zap history.
  await assert.rejects(
    request(
      client({ status: 409, data: { reason: 'error', message: 'name taken', docs: 'x' } }),
      bundle,
      '/community/v1/tags',
    ),
    { code: 'OcmgrError', status: 409, message: 'name taken' },
  );
  const sentAt = [];
  const z = client((input) => {
    sentAt.push(input.url);
    return compat;
  });
  await assert.rejects(
    creates.add_contact.operation.perform(z, {
      ...bundle,
      inputData: { destinationSourceId: 'zapier-events', userId: 'u-1', fullName: 'Ada' },
    }),
    { name: 'HaltedError' },
  );
  assert.deepEqual(sentAt, [
    'https://community.example.com/community/v1/source/zapier-events/user',
  ]);
});
test('throttling is the platform’s to raise, and nothing here disables it', async () => {
  // The middleware that turns a 429 into a ThrottledError with OCMGR's own
  // `Retry-After` runs before any app code, and `skipThrowForStatus` does not
  // switch it off. An app-level 429 branch would therefore be dead code.
  // Throttling would be disabled by setting
  // `throwForThrottlingEarly: false` on a request, so pin both halves.
  const throwForThrottling = require('zapier-platform-core/src/http-middlewares/after/throw-for-throttling');
  const resp = { status: 429, headers: new Map([['retry-after', '30']]) };
  resp.headers.get = Map.prototype.get.bind(resp.headers);
  assert.throws(
    () => throwForThrottling(resp),
    // The platform carries the delay in the serialised message, which is what
    // its runner reads back to decide when to replay the Zap.
    (error) => error.name === 'ThrottledError' && JSON.parse(error.message).delay === 30,
  );
  let sent;
  await request(
    client((input) => {
      sent = input;
      return { status: 200, data: {} };
    }),
    bundle,
    '/v1/tags',
  );
  assert.equal(sent.throwForThrottlingEarly, undefined);
});
test('dropdown pagination stops at the end and does not replay page one', async () => {
  let cursor,
    calls = 0;
  const z = client((input) => {
    calls++;
    assert.equal(input.params.cursor, calls === 1 ? undefined : 'next');
    return {
      status: 200,
      data: {
        tags: [{ id: String(calls), name: 'Tag' }],
        ...(calls === 1 ? { nextCursor: 'next' } : {}),
      },
    };
  });
  z.cursor = {
    get: async () => cursor,
    set: async (value) => {
      cursor = value;
    },
  };
  assert.equal((await triggers.tags.operation.perform(z, bundle))[0].id, '1');
  assert.equal(
    (await triggers.tags.operation.perform(z, { ...bundle, meta: { page: 1 } }))[0].id,
    '2',
  );
  assert.deepEqual(await triggers.tags.operation.perform(z, { ...bundle, meta: { page: 2 } }), []);
  assert.equal(calls, 2);
});
test('a write action reads the contact without asking for personal data', async () => {
  // Zapier's own middleware stores every response body against the Zap's run
  // history, so a `fields` group here is a copy of somebody's addresses in a
  // third party's logs — for an action whose input is a tag name.
  const reads = [];
  const z = client((input) => {
    reads.push(input);
    if (input.url.includes('/tags')) return { status: 200, data: { tags: [] } };
    return { status: 200, data: { memberId: 'member-1' } };
  });
  await creates.add_contact_tags.operation.perform(z, {
    ...bundle,
    inputData: { memberId: MEMBER, tags: ['champion'] },
  });
  const member = reads.find((r) => r.url.endsWith(`/v1/members/${MEMBER}`));
  assert.ok(member, 'expected the action to read the member');
  assert.equal(member.params?.fields, undefined);
});
test('Get Contact reads the member once, not twice', async () => {
  let members = 0;
  const z = client((input) => {
    if (input.url.endsWith('/v1/activity')) return { status: 200, data: { events: [] } };
    members++;
    assert.equal(input.params.fields, 'profile,emails,urls,custom');
    return { status: 200, data: { memberId: 'member-1', profile: {}, emails: ['a@b.test'] } };
  });
  const [found] = await searches.get_contact.operation.perform(z, {
    ...bundle,
    inputData: { memberId: MEMBER },
  });
  assert.equal(members, 1);
  assert.deepEqual(found.emails, ['a@b.test']);
});
test('contact writes resolve an email or handle using only IDs', async () => {
  for (const [lookupType, lookupValue] of [
    ['email', 'ada@example.org'],
    ['github', 'ada'],
  ]) {
    const requests = [];
    const z = client((input) => {
      requests.push(new URL(input.url).pathname);
      if (input.method === 'GET') {
        assert.deepEqual(input.params, { [lookupType]: lookupValue });
        return { status: 200, data: [{ member_id: MEMBER }] };
      }
      assert.equal(input.body.targetId, MEMBER);
      return { status: 201, data: { id: 'note' } };
    });
    await creates.add_contact_note.operation.perform(z, {
      ...bundle,
      inputData: { lookupType, lookupValue, eventId: 'event-1', body: 'Note' },
    });
    assert.deepEqual(requests, ['/community/v1/members/ids', '/v1/notes']);
  }
});
test('an ambiguous lookup or an older instance stops the contact write', async () => {
  for (const [lookup, expected] of [
    [
      { status: 200, data: [{ member_id: MEMBER }, { member_id: 'another-member' }] },
      'AmbiguousContact',
    ],
    [{ status: 404, data: {} }, 'OcmgrError'],
  ]) {
    const z = client((input) => {
      assert.equal(new URL(input.url).pathname, '/community/v1/members/ids');
      return lookup;
    });
    await assert.rejects(
      creates.add_contact_note.operation.perform(z, {
        ...bundle,
        inputData: { lookupType: 'github', lookupValue: 'ada', eventId: 'event-1', body: 'Note' },
      }),
      { code: expected },
    );
  }
});
test('a copied Contact ID resolves for searches and keeps a note retry idempotent', async () => {
  const notes = [];
  const z = client((input) => {
    const path = new URL(input.url).pathname;
    if (path === '/v1/activity') return { status: 200, data: { events: [] } };
    if (path === '/v1/notes') {
      notes.push(input.body);
      return { status: 201, data: { id: 'note' } };
    }
    assert.equal(path, `/v1/members/${MEMBER}`);
    return { status: 200, data: { memberId: MEMBER } };
  });
  const b = {
    ...bundle,
    inputData: { memberId: ` ${MEMBER}\n`, eventId: 'event-1', body: 'Note' },
  };
  const [found] = await searches.get_contact.operation.perform(z, b);
  assert.equal(found.id, MEMBER);
  await creates.add_contact_note.operation.perform(z, b);
  await creates.add_contact_note.operation.perform(z, {
    ...b,
    inputData: { ...b.inputData, memberId: MEMBER },
  });
  assert.equal(notes.length, 2);
  assert.equal(notes[0].targetId, MEMBER);
  assert.equal(notes[0].requestId, notes[1].requestId);
});
test('the contact-field picker requests the unpaginated contact catalogue exactly once', async () => {
  let requests = 0;
  const z = client((input) => {
    requests++;
    const url = new URL(input.url);
    assert.equal(url.pathname, '/v1/custom-fields');
    assert.deepEqual([...url.searchParams], [['entity_type', 'contact']]);
    assert.deepEqual(input.params ?? {}, {});
    return { status: 200, data: { fields: [{ key: 'score', name: 'Score' }] } };
  });
  const picker = triggers.custom_fields.operation;
  assert.equal(picker.canPaginate, false);
  assert.deepEqual(await picker.perform(z, bundle), [{ id: 'score', name: 'Score' }]);
  assert.deepEqual(await picker.perform(z, { ...bundle, meta: { page: 1 } }), []);
  assert.equal(requests, 1);
});
test('the activity-type dropdown shows names, not raw ids', async () => {
  const z = client({
    status: 200,
    data: [{ id: 'support_ticket_opened', displayName: 'Support ticket opened' }],
  });
  z.cursor = { get: async () => undefined, set: async () => {} };
  const [option] = await triggers.activity_types.operation.perform(z, bundle);
  assert.deepEqual(option, { id: 'support_ticket_opened', name: 'Support ticket opened' });
});
test('contact-note request key survives canonical member changes', async () => {
  let canonical = '00000000-0000-4000-8000-0000000000aa',
    keys = [];
  const z = client((input) => {
    if (input.url.endsWith('/v1/notes')) {
      keys.push(input.body.requestId);
      return { status: 201, data: { id: 'note' } };
    }
    return { status: 200, data: { memberId: canonical } };
  });
  const b = { ...bundle, inputData: { memberId: MEMBER, eventId: 'event-1', body: 'Note' } };
  await creates.add_contact_note.operation.perform(z, b);
  canonical = '00000000-0000-4000-8000-0000000000bb';
  await creates.add_contact_note.operation.perform(z, b);
  assert.equal(keys[0], keys[1]);
});
test('note retries accept equivalent contact and segment spellings', async () => {
  const id = '00000000-0000-4000-8000-00000000beef';
  const z = client(({ url, body }) => {
    if (url.endsWith('/v1/notes')) return { status: 201, data: { id: body.requestId } };
    if (url.endsWith('/v1/segments'))
      return { status: 200, data: { segments: [{ id, name: 'Champions' }] } };
    if (url.endsWith('/members/ids')) return { status: 200, data: [{ member_id: id }] };
    return { status: 200, data: { memberId: id } };
  });
  const write = async (target, eventId = 'event') => {
    const action = target.segment ? creates.add_segment_note : creates.add_contact_note;
    const note = await action.operation.perform(z, {
      ...bundle,
      inputData: { ...target, eventId, body: 'Note' },
    });
    return note.id;
  };
  for (const [one, two] of [
    [{ memberId: id }, { memberId: id.toUpperCase() }],
    [{ segment: id }, { segment: id.toUpperCase() }],
    [{ segment: 'Champions' }, { segment: ' champions ' }],
    [
      { lookupType: 'email', lookupValue: 'ada@example.test' },
      { lookupType: 'email', lookupValue: ' ADA@Example.test ' },
    ],
    [
      { lookupType: 'github', lookupValue: 'ada' },
      { lookupType: 'github', lookupValue: '@Ada' },
    ],
  ]) {
    assert.equal(await write(one), await write(two));
    assert.notEqual(await write(one), await write(two, 'another'));
  }
  assert.notEqual(await write({ memberId: id }), await write({ memberId: MEMBER }));
  assert.notEqual(await write({ memberId: id }), await write({ segment: id }));
});
test('a Contact ID that cannot be an id is not found, rather than a Zod uuid error', async () => {
  // `notFound: true` only rescues a 404, and a Common Room numeric
  // id pasted from a migrated Zap is a 400 on GET /v1/members/{id}.
  const z = client(() => assert.fail('unexpected network'));
  assert.deepEqual(
    await searches.get_contact.operation.perform(z, {
      ...bundle,
      inputData: { memberId: '12345' },
    }),
    [],
  );
  await assert.rejects(
    creates.add_contact_note.operation.perform(z, {
      ...bundle,
      inputData: { memberId: '12345', eventId: 'e1', body: 'Note' },
    }),
    { code: 'ContactNotFound' },
  );
});
test('a segment note takes the name the segment action takes', async () => {
  // /v1/notes wants a UUID; mapped segment names need resolving to IDs.
  const id = '00000000-0000-4000-8000-00000000beef';
  const seen = [];
  const z = client((input) => {
    seen.push(input.url);
    if (input.url.endsWith('/v1/segments'))
      return {
        status: 200,
        data: {
          segments: [
            { id, name: 'Champions' },
            { id: 'other', name: 'Champions (EU)' },
          ],
        },
      };
    return { status: 201, data: { id: 'note', targetId: input.body.targetId } };
  });
  const b = { ...bundle, inputData: { segment: 'Champions', eventId: 'e1', body: 'Plan' } };
  assert.equal((await creates.add_segment_note.operation.perform(z, b)).targetId, id);
  seen.length = 0;
  await creates.add_segment_note.operation.perform(z, {
    ...b,
    inputData: { ...b.inputData, segment: id },
  });
  assert.ok(!seen.some((url) => url.endsWith('/v1/segments')));
  await assert.rejects(
    creates.add_segment_note.operation.perform(z, {
      ...b,
      inputData: { ...b.inputData, segment: 'Nobody' },
    }),
    { code: 'SegmentNotFound' },
  );
});
test('segment notes find exact names on later pages and reject ambiguous names across pages', async () => {
  const id = '00000000-0000-4000-8000-00000000beef';
  const pages = [];
  let ambiguous = false;
  const z = client(({ url, params, body }) => {
    if (url.endsWith('/v1/notes')) return { status: 201, data: { targetId: body.targetId } };
    assert.equal(params.query, 'Team');
    pages.push(params.cursor);
    if (params.cursor === 'page-two')
      return { status: 200, data: { segments: [{ id, name: 'tEam' }] } };
    return {
      status: 200,
      data: {
        segments: [{ id: MEMBER, name: ambiguous ? 'TEAM' : 'A Team' }],
        nextCursor: 'page-two',
      },
    };
  });
  const b = { ...bundle, inputData: { segment: 'Team', eventId: 'e1', body: 'Plan' } };
  assert.equal((await creates.add_segment_note.operation.perform(z, b)).targetId, id);
  assert.deepEqual(pages, [undefined, 'page-two']);
  ambiguous = true;
  await assert.rejects(creates.add_segment_note.operation.perform(z, b), {
    code: 'AmbiguousSegment',
  });
});
test('segment membership trims both names and IDs with or without status', async () => {
  const urls = [];
  const z = client(({ url }) => {
    if (url.includes('/segments/')) urls.push(new URL(url).pathname);
    return { status: 200, data: { memberId: MEMBER } };
  });
  for (const segment of ['Core Team', MEMBER]) {
    for (const status of [undefined, 'Active']) {
      await creates.add_contact_to_segment.operation.perform(z, {
        ...bundle,
        inputData: { memberId: MEMBER, segment: ` ${segment}\n`, status },
      });
      assert.equal(
        urls.pop(),
        `/v1/segments/${encodeURIComponent(segment)}/members${status ? `/${MEMBER}/status` : ''}`,
      );
    }
  }
});
test('custom fields prefer UUID matches over lookalike keys and preserve key case', async () => {
  const id = '00000000-0000-4000-8000-00000000beef';
  const fields = [
    { id: MEMBER, key: id.toUpperCase() },
    { id, key: 'Nps' },
  ];
  const z = client(({ url, body }) => {
    if (url.endsWith('/v1/custom-fields')) return { status: 200, data: { fields } };
    if (body) return { status: 200, data: { field: body.field } };
    return { status: 200, data: { memberId: MEMBER } };
  });
  const update = (field) =>
    creates.update_contact_field.operation.perform(z, {
      ...bundle,
      inputData: { memberId: MEMBER, field, value: '9' },
    });
  assert.equal((await update(id.toUpperCase())).field, 'Nps');
  await assert.rejects(update('nps'), { code: 'UnknownField' });
});
test('a custom field may be named by key or by ID, and costs one round trip', async () => {
  // The contact read and the field list are independent.
  const order = [];
  const z = client((input) => {
    order.push(input.url);
    if (input.url.endsWith('/v1/custom-fields'))
      return { status: 200, data: { fields: [{ id: 'field-1', key: 'nps', name: 'NPS' }] } };
    if (input.url.includes('/custom-fields'))
      return { status: 200, data: { field: input.body.field, value: input.body.value } };
    return { status: 200, data: { memberId: 'member-1' } };
  });
  const run = (fieldRef) =>
    creates.update_contact_field.operation.perform(z, {
      ...bundle,
      inputData: {
        memberId: '00000000-0000-4000-8000-000000000001',
        field: fieldRef,
        value: '9',
      },
    });
  assert.equal((await run('nps')).field, 'nps');
  assert.equal((await run('field-1')).field, 'nps');
  // Neither read waits on the other: both are issued before either resolves.
  assert.deepEqual(
    order
      .slice(0, 2)
      .map((url) => url.endsWith('/v1/custom-fields'))
      .sort(),
    [false, true],
  );
  await assert.rejects(run('not-a-field'), { code: 'UnknownField' });
});
test('the connection test refuses a key that cannot write', async () => {
  // Every action here writes, so a read-only key has to fail at
  // the connection screen rather than in somebody's task history.
  const app2 = require('../operations');
  const withRole = (role) =>
    client((input) =>
      input.url.endsWith('/api/v2/me')
        ? { status: 200, data: { success: true, data: { role } } }
        : { status: 200, data: { communityName: 'Acme', jti: 'key-1' } },
    );
  assert.equal((await app2.authentication.test(withRole('member'), bundle)).communityName, 'Acme');
  assert.equal((await app2.authentication.test(withRole('admin'), bundle)).communityName, 'Acme');
  await assert.rejects(app2.authentication.test(withRole('viewer'), bundle), {
    code: 'AuthenticationError',
  });
});
test('the register step is documented as a person’s, not a runnable line', () => {
  // Keep interactive registration separate from the commands a reader pastes.
  const { readFileSync } = require('node:fs');
  const { join } = require('node:path');
  const doc = readFileSync(join(__dirname, '../../../docs/zapier.md'), 'utf8');
  const blocks = [...doc.matchAll(/```sh\n([\s\S]*?)```/g)].map((m) => m[1]);
  assert.ok(
    blocks.every((block) => !block.includes('zapier-platform register')),
    'register must not appear inside a runnable block',
  );
  assert.match(doc, /zapier-platform register "OCMGR"/);
  assert.match(doc, /a step a person completes/);
});
