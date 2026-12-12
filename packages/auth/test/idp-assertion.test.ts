import { exportJWK, generateKeyPair, type JWK, type JWTPayload, SignJWT } from 'jose';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  type AssertionIssuer,
  type AssertionMember,
  type AssertionReceipt,
  createIdpAssertionValidator,
  IdpAssertionRefusal,
  type IdpAssertionRepository,
  type IdpAssertionResult,
  type ValidateIdpAssertionInput,
} from '../src/idp-assertion.js';

const publicUrl = 'https://datum.example.com';
const workspaceId = '00000000-0000-4000-8000-000000000001';
const elsewhere = '00000000-0000-4000-8000-000000000002';
const issuer = 'https://idp.example.com';
const jwksUri = 'https://keys.example.com/jwks';
const time = 1_800_000_000;
let rsa: Awaited<ReturnType<typeof generateKeyPair>>;
let ec: Awaited<ReturnType<typeof generateKeyPair>>;
let rsaJwk: JWK;
let ecJwk: JWK;
beforeAll(async () => {
  [rsa, ec] = await Promise.all([generateKeyPair('RS256'), generateKeyPair('ES256')]);
  rsaJwk = { ...(await exportJWK(rsa.publicKey)), kid: 'rsa', alg: 'RS256' };
  ecJwk = { ...(await exportJWK(ec.publicKey)), kid: 'ec', alg: 'ES256' };
});

async function token(
  changes: Record<string, unknown> = {},
  header: Record<string, unknown> = {},
  key = rsa.privateKey,
) {
  const payload: JWTPayload = {
    iss: issuer,
    sub: 'person-123',
    aud: publicUrl,
    iat: time,
    exp: time + 300,
    jti: 'subject-jti',
    client_id: 'client-1',
    ...changes,
  };
  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'RS256', kid: 'rsa', typ: 'oauth-id-jag+jwt', ...header })
    .sign(key);
}
const exchangeToken = (changes: Record<string, unknown> = {}) => token(changes, { typ: 'at+jwt' });
function fixture() {
  const trust: AssertionIssuer = {
    id: 'trust-1',
    workspaceId,
    issuer,
    jwksUri,
    enabled: true,
    allowedGrants: ['jwt_bearer', 'token_exchange'],
    acceptedAudiences: [publicUrl],
  };
  const state = {
    now: time * 1000,
    trusts: [trust],
    member: { userId: 'user-1', role: 'member' } as AssertionMember | null,
    keys: [rsaJwk, ecJwk],
  };
  const receipts = new Map<string, AssertionReceipt>();
  const findTrustedIssuers = vi.fn<IdpAssertionRepository['findTrustedIssuers']>(async (q) =>
    state.trusts.filter(
      (t) =>
        t.issuer === q.issuer &&
        t.enabled &&
        t.allowedGrants.includes(q.grant) &&
        (q.workspaceId === undefined || q.workspaceId === t.workspaceId),
    ),
  );
  const resolveMember = vi.fn<IdpAssertionRepository['resolveMember']>(async () => state.member);
  const consumeJtis = vi.fn<IdpAssertionRepository['consumeJtis']>(async (rows) => {
    const keys = rows.map((r) => JSON.stringify([r.issuerId, r.jti]));
    if (new Set(keys).size !== keys.length || keys.some((k) => receipts.has(k))) return false;
    for (const row of rows) receipts.set(JSON.stringify([row.issuerId, row.jti]), row);
    return true;
  });
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ keys: state.keys }));
  const repository = {
    findTrustedIssuers,
    resolveMember,
    consumeJtis,
    workspaceExists: vi.fn(async (id: string) => [workspaceId, elsewhere].includes(id)),
  };
  const validate = createIdpAssertionValidator({
    publicUrl,
    repository,
    fetch: fetcher,
    now: () => state.now,
  });
  const run = async (raw: string, extra: Partial<ValidateIdpAssertionInput> = {}) =>
    validate({
      token: raw,
      grant: 'jwt_bearer',
      resource: `${publicUrl}/mcp/${workspaceId}`,
      clientId: 'client-1',
      requestedScopes: ['read', 'write'],
      ...extra,
    });
  return { state, trust, receipts, fetcher, repository, run, validate };
}
function accepted(result: IdpAssertionResult) {
  expect(result).not.toBeInstanceOf(IdpAssertionRefusal);
  if (result instanceof IdpAssertionRefusal) throw result;
  return result;
}
function refused(result: IdpAssertionResult | undefined, reason: IdpAssertionRefusal['reason']) {
  expect(result).toBeInstanceOf(IdpAssertionRefusal);
  if (!(result instanceof IdpAssertionRefusal)) throw new Error('Expected refusal');
  expect(result.reason).toBe(reason);
  expect(result.toOAuthError()).toEqual({
    error:
      reason === 'empty_scope'
        ? 'invalid_scope'
        : reason === 'resource'
          ? 'invalid_target'
          : 'invalid_grant',
    error_description:
      reason === 'empty_scope'
        ? 'No requested scope is permitted.'
        : reason === 'resource'
          ? 'The requested resource is not a valid target.'
          : 'The identity assertion could not be accepted.',
  });
  expect(JSON.parse(JSON.stringify(result))).toEqual(result.toOAuthError());
}

it.each(['RS256', 'ES256'])('verifies %s, returns live identity and caps scopes', async (alg) => {
  const f = fixture();
  const raw = await token(
    {},
    { alg, kid: alg === 'RS256' ? 'rsa' : 'ec' },
    alg === 'RS256' ? rsa.privateKey : ec.privateKey,
  );
  expect(
    accepted(await f.run(raw, { requestedScopes: ['read', 'admin', 'write', 'read', 'unknown'] })),
  ).toMatchObject({
    workspaceId,
    issuerId: 'trust-1',
    userId: 'user-1',
    role: 'member',
    subject: 'person-123',
    scopes: ['read', 'write'],
    claims: { iss: issuer, sub: 'person-123' },
  });
  expect(f.repository.consumeJtis).toHaveBeenCalledWith([
    {
      issuerId: 'trust-1',
      jti: 'subject-jti',
      expiresAt: new Date((time + 360) * 1000),
      grant: 'jwt_bearer',
      audiences: [publicUrl],
    },
  ]);
  expect(f.repository.resolveMember).toHaveBeenCalledWith({
    workspaceId,
    issuer,
    subject: 'person-123',
    emailVerified: false,
  });
});

it.each(['untrusted', 'other workspace', 'disabled', 'grant disallowed'])(
  'refuses %s trust before fetching',
  async (kind) => {
    const f = fixture();
    if (kind === 'untrusted') f.state.trusts = [];
    if (kind === 'other workspace') f.trust.workspaceId = elsewhere;
    if (kind === 'disabled') f.trust.enabled = false;
    if (kind === 'grant disallowed') f.trust.allowedGrants = ['token_exchange'];
    refused(await f.run(await token()), 'issuer');
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.repository.consumeJtis).not.toHaveBeenCalled();
  },
);

it('resolves a resource-less bearer only to one enabled, grant-allowing workspace', async () => {
  const f = fixture();
  const raw = await token();
  // Omit the resource rather than passing undefined (exact optional types).
  const validator = createIdpAssertionValidator({
    publicUrl,
    repository: f.repository,
    fetch: f.fetcher,
    now: () => time * 1000,
  });
  const input = {
    token: raw,
    grant: 'jwt_bearer' as const,
    clientId: 'client-1',
    requestedScopes: ['read'],
  };
  const secondTrust = { ...f.trust, id: 'trust-2', workspaceId: elsewhere };
  f.state.trusts.push(secondTrust);
  refused(await validator(input), 'ambiguous_workspace');
  expect(f.repository.consumeJtis).not.toHaveBeenCalled();
  secondTrust.enabled = false;
  expect(accepted(await validator(input)).workspaceId).toBe(workspaceId);
  f.trust.allowedGrants = ['token_exchange'];
  refused(await validator(input), 'issuer');
});

it.each([
  ['wrong audience', { aud: 'elsewhere' }, 'audience'],
  ['missing audience', { aud: undefined }, 'audience'],
  ['missing exp', { exp: undefined }, 'expired'],
  ['expired exp', { exp: time - 61 }, 'expired'],
  ['exp at exclusion boundary', { exp: time - 60 }, 'expired'],
  ['missing iat', { iat: undefined }, 'issued_at'],
  ['future iat', { iat: time + 61 }, 'issued_at'],
  ['future nbf', { nbf: time + 61 }, 'not_before'],
  ['missing jti', { jti: undefined }, 'jti'],
  ['oversize jti', { jti: 'x'.repeat(1025) }, 'jti'],
  ['missing sub', { sub: undefined }, 'subject'],
  ['mismatched client', { client_id: 'another-client' }, 'client_id'],
  ['missing client', { client_id: undefined }, 'client_id'],
  ['empty jti', { jti: '' }, 'claims'],
] as const)('refuses %s without burning a receipt', async (_label, changes, reason) => {
  const f = fixture();
  refused(await f.run(await token(changes)), reason);
  expect(f.repository.consumeJtis).not.toHaveBeenCalled();
  accepted(await f.run(await token()));
});

it.each([
  { exp: time - 59 },
  { iat: time + 59 },
  { nbf: time + 59 },
  { iat: time + 60, nbf: time + 60 },
])('accepts clock skew %j', async (changes) => {
  accepted(await fixture().run(await token(changes)));
});

it('accepts an audience array containing a configured audience', async () => {
  const f = fixture();
  f.trust.acceptedAudiences = ['one', publicUrl];
  accepted(await f.run(await token({ aud: ['other', publicUrl] })));
});

it.each(['none', 'HS256', 'HS384', 'HS512'])(
  'refuses %s before any key or issuer lookup',
  async (alg) => {
    const f = fixture();
    const encoded = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const raw = `${encoded({ alg })}.${encoded({ iss: issuer })}.${alg === 'none' ? '' : 'c2ln'}`;
    refused(await f.run(raw), 'algorithm');
    expect(f.repository.findTrustedIssuers).not.toHaveBeenCalled();
    expect(f.fetcher).not.toHaveBeenCalled();
  },
);

it('rejects a bad signature without refreshing JWKS or burning its jti', async () => {
  const f = fixture();
  const other = await generateKeyPair('RS256');
  refused(await f.run(await token({}, {}, other.privateKey)), 'signature');
  expect(f.fetcher).toHaveBeenCalledTimes(1);
  expect(f.repository.consumeJtis).not.toHaveBeenCalled();
});

it.each([undefined, 'JWT', 'OAuth-id-jag+jwt'])(
  'requires the exact protected typ (%s)',
  async (typ) => {
    const f = fixture();
    refused(await f.run(await token({}, { typ })), 'typ');
    expect(f.receipts.size).toBe(0);
  },
);

it.each(['saml_nameid', 'saml-nameid'])(
  'passes a verified %s identity to the member lookup',
  async (format) => {
    const f = fixture();
    const saml = { issuer: 'http://www.okta.com/app', nameid: 'stable-name-id' };
    accepted(await f.run(await token({ sub_id: { format, ...saml } })));
    expect(f.repository.resolveMember).toHaveBeenCalledWith({
      workspaceId,
      issuer,
      subject: 'person-123',
      saml,
      emailVerified: false,
    });
  },
);

it('rejects an incomplete SAML identifier before resolving membership', async () => {
  const f = fixture();
  refused(
    await f.run(await token({ sub_id: { format: 'saml_nameid', nameid: 'stable-name-id' } })),
    'subject',
  );
  expect(f.repository.resolveMember).not.toHaveBeenCalled();
});

it('refuses non-members and forwards only a boolean verified email claim to the mapper', async () => {
  const f = fixture();
  f.state.member = null;
  const result = await f.run(await token({ email: 'person@example.com', email_verified: 'true' }));
  refused(result, 'not_member');
  expect(result).toHaveProperty('step', 'member_lookup');
  expect(f.repository.resolveMember).toHaveBeenLastCalledWith({
    workspaceId,
    issuer,
    subject: 'person-123',
    email: 'person@example.com',
    emailVerified: false,
  });
  expect(f.receipts.size).toBe(0);
});

it('intersects live role scopes, preserving owner/read implication and refusing an empty intersection', async () => {
  const f = fixture();
  refused(await f.run(await token(), { requestedScopes: ['admin'] }), 'empty_scope');
  expect(f.receipts.size).toBe(0);
  f.state.member = { userId: 'user-1', role: 'owner' };
  expect(
    accepted(await f.run(await token(), { requestedScopes: ['read', 'write', 'admin'] })).scopes,
  ).toEqual(['read', 'write', 'admin']);
  f.state.member.role = 'viewer';
  expect(accepted(await f.run(await token({ jti: 'viewer' }))).scopes).toEqual(['read']);
});

it('lets exactly one concurrent validation consume the same jti', async () => {
  const f = fixture();
  const raw = await token();
  const results = await Promise.all([f.run(raw), f.run(raw)]);
  expect(results.filter((r) => !(r instanceof IdpAssertionRefusal))).toHaveLength(1);
  refused(
    results.find((r) => r instanceof IdpAssertionRefusal),
    'replay',
  );
  expect(f.receipts.size).toBe(1);
});

it('refetches once on unknown kid, coalesces rotation and rate-limits further misses', async () => {
  const f = fixture();
  f.state.keys = [rsaJwk];
  accepted(await f.run(await token()));
  f.state.keys = [ecJwk];
  const rotated = await token({ jti: 'rotated' }, { alg: 'ES256', kid: 'ec' }, ec.privateKey);
  const rotated2 = await token({ jti: 'rotated2' }, { alg: 'ES256', kid: 'ec' }, ec.privateKey);
  (await Promise.all([f.run(rotated), f.run(rotated2)])).forEach(accepted);
  expect(f.fetcher).toHaveBeenCalledTimes(2);
  refused(await f.run(await token({}, { kid: 'unknown' })), 'jwks');
  expect(f.fetcher).toHaveBeenCalledTimes(2);
  f.state.now += 30_000;
  refused(await f.run(await token({}, { kid: 'unknown' })), 'jwks');
  expect(f.fetcher).toHaveBeenCalledTimes(3);
});

it('uses only the pinned URI, reuses cached keys and expires the cache after five minutes', async () => {
  const f = fixture();
  accepted(
    await f.run(
      await token({}, { jku: 'https://evil.example/jwks', x5u: 'https://evil.example/cert' }),
    ),
  );
  accepted(await f.run(await token({ jti: 'second' })));
  expect(f.fetcher).toHaveBeenCalledTimes(1);
  expect(f.fetcher).toHaveBeenCalledWith(jwksUri);
  f.state.now += 300_000;
  accepted(await f.run(await token({ jti: 'third', iat: time + 300, exp: time + 600 })));
  expect(f.fetcher).toHaveBeenCalledTimes(2);
});

it('shares a cache by pinned URI across distinct trust rows', async () => {
  const f = fixture();
  accepted(await f.run(await token()));
  f.state.trusts.push({ ...f.trust, id: 'trust-2', issuer: 'https://second.example.com' });
  accepted(await f.run(await token({ iss: 'https://second.example.com', jti: 'second' })));
  expect(f.fetcher).toHaveBeenCalledTimes(1);
});

it('masks transport and repository errors and rate-limits failed JWKS fetches', async () => {
  const f = fixture();
  f.fetcher.mockRejectedValue(new Error('secret upstream diagnostic'));
  const raw = await token();
  refused(await f.run(raw), 'jwks');
  refused(await f.run(raw), 'jwks');
  expect(f.fetcher).toHaveBeenCalledTimes(1);
  f.repository.findTrustedIssuers.mockRejectedValue(new Error('sensitive SQL'));
  refused(await f.run(raw), 'repository');
  expect(f.receipts.size).toBe(0);
});

it.each(['http', 'json', 'jwks'])(
  'refuses failed or malformed JWKS responses (%s)',
  async (kind) => {
    const f = fixture();
    f.fetcher.mockImplementation(async () =>
      kind === 'http'
        ? new Response('private upstream body', { status: 503 })
        : kind === 'json'
          ? new Response('not json')
          : Response.json({ keys: 'invalid' }),
    );
    refused(await f.run(await token()), 'jwks');
    expect(f.receipts.size).toBe(0);
  },
);

it('does not let cached keys bypass a subsequent issuer disable or role demotion', async () => {
  const f = fixture();
  accepted(await f.run(await token()));
  f.trust.enabled = false;
  const next = await token({ jti: 'next' });
  refused(await f.run(next), 'issuer');
  f.trust.enabled = true;
  f.state.member = { userId: 'user-1', role: 'viewer' };
  refused(await f.run(next, { requestedScopes: ['write'] }), 'empty_scope');
  expect(accepted(await f.run(next)).scopes).toEqual(['read']);
  expect(f.fetcher).toHaveBeenCalledTimes(1);
});

it('rechecks expiration after slow verification/mapping before consuming a receipt', async () => {
  const f = fixture();
  f.repository.resolveMember.mockImplementation(async () => {
    f.state.now += 61_000;
    return f.state.member;
  });
  refused(await f.run(await token({ exp: time })), 'expired');
  expect(f.repository.consumeJtis).not.toHaveBeenCalled();
});

it('uses the public-only production transport even if a stored URI targets loopback', async () => {
  const f = fixture();
  f.trust.jwksUri = 'https://127.0.0.1/jwks';
  const validate = createIdpAssertionValidator({
    publicUrl,
    repository: f.repository,
    now: () => time * 1000,
  });
  refused(
    await validate({
      token: await token(),
      grant: 'jwt_bearer',
      clientId: 'client-1',
      requestedScopes: ['read'],
    }),
    'jwks',
  );
});

it.each(['garbage', '', 'x'.repeat(65_537)])(
  'refuses malformed/oversize tokens (%#)',
  async (raw) => {
    const f = fixture();
    refused(await f.run(raw), 'malformed_token');
    expect(f.fetcher).not.toHaveBeenCalled();
  },
);

it.each([
  `${publicUrl}/mcp/not-a-uuid`,
  `https://elsewhere.example/mcp/${workspaceId}`,
  `${publicUrl}/mcp/${workspaceId}?x=1`,
])('refuses invalid resources (%s)', async (resource) => {
  const f = fixture();
  refused(await f.run(await token(), { resource }), 'resource');
  expect(f.fetcher).not.toHaveBeenCalled();
});

describe('token exchange actors', () => {
  it('keeps signed ID-JAG assertions out of both token-exchange positions', async () => {
    const f = fixture();
    refused(await f.run(await token(), { grant: 'token_exchange' }), 'typ');
    refused(
      await f.run(await exchangeToken(), {
        grant: 'token_exchange',
        actorToken: await token({ jti: 'actor' }),
      }),
      'typ',
    );
    expect(f.receipts.size).toBe(0);
  });
  it('requires bearer inputs when exchanging subject and actor tokens', async () => {
    const f = fixture();
    const bound = await exchangeToken({ cnf: { jkt: 'test-key' } });
    refused(await f.run(bound, { grant: 'token_exchange' }), 'claims');
    refused(
      await f.run(await exchangeToken(), { grant: 'token_exchange', actorToken: bound }),
      'claims',
    );
    expect(f.receipts.size).toBe(0);
  });
  it('requires resource and ignores bearer-only typ/client binding', async () => {
    const f = fixture();
    const validate = createIdpAssertionValidator({
      publicUrl,
      repository: f.repository,
      fetch: f.fetcher,
    });
    refused(
      await validate({
        token: await exchangeToken(),
        grant: 'token_exchange',
        clientId: 'client-1',
        requestedScopes: ['read'],
      }),
      'resource',
    );
    const result = accepted(
      await f.run(await exchangeToken({ client_id: undefined }), {
        grant: 'token_exchange',
      }),
    );
    expect(result.claims.act).toEqual({ sub: 'client-1', client: true });
  });

  it('wraps a subject chain with the verified service actor and consumes both receipts', async () => {
    const f = fixture();
    f.state.trusts.push({
      ...f.trust,
      id: 'actor-trust',
      issuer: 'https://service-idp.example.com',
    });
    const previous = {
      sub: 'previous-service',
      iss: issuer,
      name: 'Previous service',
      act: { sub: 'oldest-service' },
    };
    const actorToken = await exchangeToken({
      iss: 'https://service-idp.example.com',
      sub: 'service-1',
      jti: 'actor-jti',
      client_id: undefined,
    });
    const result = accepted(
      await f.run(await exchangeToken({ act: previous }), { grant: 'token_exchange', actorToken }),
    );
    expect(result.claims.act).toEqual({
      sub: 'service-1',
      iss: 'https://service-idp.example.com',
      act: previous,
    });
    expect(result.actorIssuerId).toBe('actor-trust');
    expect(f.repository.resolveMember).toHaveBeenCalledTimes(1);
    expect(f.receipts.size).toBe(2);
  });

  it('wraps a subject chain with the authenticated client when no actor token is given', async () => {
    const f = fixture();
    expect(
      accepted(
        await f.run(await exchangeToken({ act: { sub: 'prior' } }), { grant: 'token_exchange' }),
      ).claims.act,
    ).toEqual({ sub: 'client-1', client: true, act: { sub: 'prior' } });
  });

  it.each([
    'untrusted',
    'other workspace',
    'disabled',
    'grant disallowed',
    'wrong aud',
    'expired',
    'missing jti',
    'chain',
  ])('refuses actor %s without consuming either receipt', async (kind) => {
    const f = fixture();
    const actorTrust = { ...f.trust, id: 'actor-trust', issuer: 'https://actor.example.com' };
    f.state.trusts.push(actorTrust);
    const changes: Record<string, unknown> = {
      iss: actorTrust.issuer,
      sub: 'service',
      jti: 'actor-jti',
    };
    if (kind === 'untrusted') changes.iss = 'https://evil.example.com';
    if (kind === 'other workspace') actorTrust.workspaceId = elsewhere;
    if (kind === 'disabled') actorTrust.enabled = false;
    if (kind === 'grant disallowed') actorTrust.allowedGrants = ['jwt_bearer'];
    if (kind === 'wrong aud') changes.aud = 'wrong';
    if (kind === 'expired') changes.exp = time - 61;
    if (kind === 'missing jti') changes.jti = undefined;
    if (kind === 'chain') changes.act = { sub: 'previous' };
    const reason =
      kind === 'wrong aud'
        ? 'audience'
        : kind === 'expired'
          ? 'expired'
          : kind === 'missing jti'
            ? 'jti'
            : kind === 'chain'
              ? 'actor_chain'
              : 'issuer';
    refused(
      await f.run(await exchangeToken(), {
        grant: 'token_exchange',
        actorToken: await exchangeToken(changes),
      }),
      reason,
    );
    expect(f.repository.consumeJtis).not.toHaveBeenCalled();
  });

  it('refuses actor chains even when the act value is null', async () => {
    const f = fixture();
    refused(
      await f.run(await exchangeToken(), {
        grant: 'token_exchange',
        actorToken: await exchangeToken({ jti: 'actor', act: null }),
      }),
      'actor_chain',
    );
  });

  it('keeps a fresh subject unconsumed when the actor jti was replayed', async () => {
    const f = fixture();
    const actorToken = await exchangeToken({ sub: 'service', jti: 'actor' });
    accepted(await f.run(await exchangeToken(), { grant: 'token_exchange', actorToken }));
    const fresh = await exchangeToken({ jti: 'fresh' });
    refused(await f.run(fresh, { grant: 'token_exchange', actorToken }), 'replay');
    accepted(await f.run(fresh, { grant: 'token_exchange' }));
  });

  it('caps the resulting chain at four levels, including the new outer actor', async () => {
    const f = fixture();
    const three = { sub: 'one', act: { sub: 'two', act: { sub: 'three' } } };
    accepted(await f.run(await exchangeToken({ act: three }), { grant: 'token_exchange' }));
    refused(
      await f.run(await exchangeToken({ jti: 'deep', act: { sub: 'four', act: three } }), {
        grant: 'token_exchange',
      }),
      'actor_depth',
    );
    refused(
      await f.run(
        await token({
          jti: 'deeper',
          act: { sub: 'five', act: { sub: 'four', act: three } },
        }),
      ),
      'actor_depth',
    );
  });

  it.each([null, 'actor', {}, { sub: 42 }, { sub: 'actor', act: null }])(
    'refuses malformed subject actor chains (%j)',
    async (act) => {
      const f = fixture();
      refused(
        await f.run(await exchangeToken({ act }), { grant: 'token_exchange' }),
        'actor_chain',
      );
      expect(f.receipts.size).toBe(0);
    },
  );

  it('refuses actor_token on jwt_bearer and preserves a valid bearer subject chain', async () => {
    const f = fixture();
    refused(
      await f.run(await token(), { actorToken: await token({ jti: 'actor' }) }),
      'actor_not_allowed',
    );
    expect(accepted(await f.run(await token({ act: { sub: 'prior' } }))).claims.act).toEqual({
      sub: 'prior',
    });
  });
});

it('defers receipt consumption to the atomic grant commit and preserves a policy-refused jti', async () => {
  const f = fixture();
  const input: ValidateIdpAssertionInput = {
    token: await token(),
    grant: 'jwt_bearer',
    resource: `${publicUrl}/mcp/${workspaceId}`,
    clientId: 'client-1',
    requestedScopes: ['read', 'admin'],
  };
  const commit = vi.fn(async () => {
    throw new IdpAssertionRefusal('grant_policy');
  });
  const result = await f.validate(input, commit);
  refused(result, 'grant_policy');
  expect(result).toHaveProperty('step', 'grant_issuance');
  expect(commit).toHaveBeenCalledWith(
    expect.objectContaining({ scopes: ['read'], userId: 'user-1', issuerId: 'trust-1' }),
    [expect.objectContaining({ issuerId: 'trust-1', jti: 'subject-jti' })],
  );
  expect(f.repository.consumeJtis).not.toHaveBeenCalled();
  accepted(
    await f.validate(input, async (_identity, receipts) => f.repository.consumeJtis(receipts)),
  );
  expect(f.receipts.size).toBe(1);
});

it('never calls grant commit until assertion checks pass', async () => {
  const f = fixture();
  const commit = vi.fn(async () => true);
  refused(
    await f.validate(
      {
        token: await token({ aud: 'wrong' }),
        grant: 'jwt_bearer',
        resource: `${publicUrl}/mcp/${workspaceId}`,
        clientId: 'client-1',
        requestedScopes: ['read'],
      },
      commit,
    ),
    'audience',
  );
  expect(commit).not.toHaveBeenCalled();
  expect(f.receipts.size).toBe(0);
});

describe('ID-JAG resource and scope profile', () => {
  const resource = `${publicUrl}/mcp/${workspaceId}`;
  function withoutResource(f: ReturnType<typeof fixture>, raw: string, requestedScopes?: string[]) {
    return f.validate({
      token: raw,
      grant: 'jwt_bearer',
      clientId: 'client-1',
      ...(requestedScopes === undefined ? {} : { requestedScopes }),
    });
  }
  it('uses the signed resource claim to disambiguate multiple workspace trusts', async () => {
    const f = fixture();
    f.state.trusts.push({ ...f.trust, id: 'second', workspaceId: elsewhere });
    expect(accepted(await withoutResource(f, await token({ resource }))).workspaceId).toBe(
      workspaceId,
    );
    expect(f.repository.findTrustedIssuers).toHaveBeenCalledWith({
      issuer,
      grant: 'jwt_bearer',
      workspaceId,
    });
  });
  it('accepts identical request and claim resources', async () => {
    expect(accepted(await fixture().run(await token({ resource }))).workspaceId).toBe(workspaceId);
  });
  it.each([
    '',
    'https://elsewhere.test/mcp',
    `${publicUrl}/mcp/${workspaceId}/`,
    `${publicUrl}/mcp/${workspaceId}/gateway/test`,
    `${publicUrl}/mcp/00000000-0000-4000-8000-000000000003`,
    null,
    [resource],
    42,
  ])('refuses unpublished or malformed claim resource (%j)', async (claim) => {
    const f = fixture();
    refused(await withoutResource(f, await token({ resource: claim })), 'resource');
    expect(f.repository.consumeJtis).not.toHaveBeenCalled();
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it('refuses an unknown workspace in the request as invalid_target', async () => {
    const f = fixture();
    refused(
      await f.run(await token(), {
        resource: `${publicUrl}/mcp/00000000-0000-4000-8000-000000000003`,
      }),
      'resource',
    );
  });
  it('refuses a mismatched request without burning the assertion receipt', async () => {
    const f = fixture();
    const raw = await token({ resource });
    refused(await f.run(raw, { resource: `${publicUrl}/mcp/${elsewhere}` }), 'resource');
    expect(f.repository.consumeJtis).not.toHaveBeenCalled();
    accepted(await f.run(raw));
  });
  it('does not let a claim bypass the selected workspace trust or signature', async () => {
    const f = fixture();
    refused(
      await withoutResource(f, await token({ resource: `${publicUrl}/mcp/${elsewhere}` })),
      'issuer',
    );
    const wrongKey = await generateKeyPair('RS256');
    refused(
      await withoutResource(f, await token({ resource }, {}, wrongKey.privateKey)),
      'signature',
    );
    expect(f.repository.consumeJtis).not.toHaveBeenCalled();
  });
  it('requires the authorization-server audience, not the MCP resource audience', async () => {
    const f = fixture();
    f.trust.acceptedAudiences.push(resource);
    refused(await f.run(await token({ aud: resource, resource })), 'audience');
    expect(f.repository.consumeJtis).not.toHaveBeenCalled();
    accepted(await f.run(await token({ aud: publicUrl, resource })));
  });
  it('does not use subject resource or scope claims for token exchange', async () => {
    const f = fixture();
    const raw = await exchangeToken({ resource, scope: 'admin' });
    refused(
      await f.validate({
        token: raw,
        grant: 'token_exchange',
        clientId: 'client-1',
        requestedScopes: ['read'],
      }),
      'resource',
    );
    expect(accepted(await f.run(raw, { grant: 'token_exchange' })).scopes).toEqual([
      'read',
      'write',
    ]);
  });
  it.each([
    { role: 'member', scopes: ['read', 'write'] },
    { role: 'viewer', scopes: ['read'] },
    { role: 'owner', scopes: ['read', 'write'] },
  ] as const)('defaults non-Datum requests safely for $role', async ({ role, scopes }) => {
    const f = fixture();
    f.state.member = { userId: 'user-1', role };
    expect(
      accepted(
        await f.run(await token(), {
          requestedScopes: ['openid', 'profile', 'email', 'offline_access', 'unknown'],
        }),
      ).scopes,
    ).toEqual(scopes);
  });
  it.each([
    { request: undefined, claim: undefined, expected: ['read', 'write'] },
    { request: [], claim: undefined, expected: ['read', 'write'] },
    { request: undefined, claim: 'openid profile', expected: ['read', 'write'] },
    { request: undefined, claim: 'read admin', expected: ['read', 'admin'] },
    { request: ['read', 'admin'], claim: undefined, expected: ['read', 'admin'] },
    { request: ['read', 'write'], claim: 'read', expected: ['read'] },
    { request: ['write'], claim: 'openid profile', expected: ['write'] },
    { request: ['openid', 'profile'], claim: 'read admin', expected: ['read'] },
    { request: ['read'], claim: 'read admin', expected: ['read'] },
    { request: undefined, claim: 'read', expected: ['read'] },
  ])(
    'applies request precedence, safe defaults and the signed ceiling (%j)',
    async ({ request, claim, expected }) => {
      const f = fixture();
      f.state.member = { userId: 'user-1', role: 'owner' };
      expect(
        accepted(await withoutResource(f, await token({ scope: claim }), request)).scopes,
      ).toEqual(expected);
    },
  );
  it('refuses a Datum request narrowed to empty without burning its jti', async () => {
    const f = fixture();
    const raw = await token({ scope: 'read' });
    refused(await f.run(raw, { requestedScopes: ['write', 'admin'] }), 'empty_scope');
    expect(f.repository.consumeJtis).not.toHaveBeenCalled();
    expect(accepted(await f.run(raw, { requestedScopes: ['read'] })).scopes).toEqual(['read']);
  });
  it('does not infer admin when non-Datum request scopes meet an admin-only ceiling', async () => {
    const f = fixture();
    f.state.member = { userId: 'user-1', role: 'owner' };
    refused(
      await f.run(await token({ scope: 'admin' }), { requestedScopes: ['openid'] }),
      'empty_scope',
    );
  });
  it('refuses a malformed signed scope claim', async () => {
    const f = fixture();
    refused(await f.run(await token({ scope: ['read'] })), 'claims');
    expect(f.repository.consumeJtis).not.toHaveBeenCalled();
  });
});
