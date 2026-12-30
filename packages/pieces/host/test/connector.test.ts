import { parseMapping, runSamples } from '@ocmgr/connector-catalogue';
import { supportsWebhookSetup } from '@ocmgr/core';
import { describe, expect, it } from 'vitest';
import {
  allPieceMappings,
  pieceMapping,
  pieceMappings,
  sinkPieceMappings,
} from '../src/catalogue.js';
import { createPieceConnector, isSinkOnlyPiece, runRecipe } from '../src/connector.js';
import { authValue, substitute } from '../src/runtime.js';

describe('reviewed piece recipes', () => {
  it('declares a webhook surface only for mappings with an inbound trigger', () => {
    for (const mapping of allPieceMappings()) {
      const connector = createPieceConnector(mapping);
      const inbound = mapping.piece.triggers.some(
        (t) => t.kind === 'WEBHOOK' || t.kind === 'gateway' || t.kind === 'signed-webhook',
      );
      expect(typeof connector.handleWebhook === 'function', mapping.id).toBe(inbound);
      // A signed webhook is verified at the gateway, network-free, before intake.
      expect(
        typeof connector.verifyWebhook === 'function',
        `${mapping.id} verifies a signature`,
      ).toBe(mapping.piece.triggers.some((t) => t.kind === 'signed-webhook'));
    }
  });

  it('offers setup for signed pieces using the URL secret, while polling and sinks stay hidden', () => {
    for (const mapping of allPieceMappings()) {
      const connector = createPieceConnector(mapping);
      const signed = mapping.piece.triggers.some((t) => t.kind === 'signed-webhook');
      expect(supportsWebhookSetup(connector), mapping.id).toBe(signed || mapping.id === 'hubspot');
      expect(connector.webhookSecretKey, mapping.id).toBe(signed ? 'secret' : undefined);
    }
  });

  it('does not collapse every deleted Reddit author into one identity', async () => {
    const m = pieceMapping('reddit');
    const connector = createPieceConnector(m, {
      invoke: async () => ({
        ok: true,
        result: {
          status: 200,
          body: {
            data: {
              children: [
                {
                  data: {
                    name: 't3_removed',
                    subreddit: 'community',
                    author: '[deleted]',
                    created_utc: 1789128000,
                  },
                },
                // Reddit's moderation bot, which posts every scheduled thread.
                {
                  data: {
                    name: 't3_weekly',
                    subreddit: 'community',
                    author: 'AutoModerator',
                    created_utc: 1789128000,
                  },
                },
              ],
              after: null,
            },
          },
        },
        store: {},
      }),
    });
    const page = await connector.backfill(
      {
        connectionId: 'c',
        ingestRunId: 'r',
        config: { enabled: true, subreddit: 'community' },
        credentials: { access_token: 'key' },
        now: () => new Date().toISOString(),
      },
      null,
    );
    expect(page.fragments).toEqual([]);
    expect(page.activities).toEqual([]);
  });
  /**
   * A sink writes through a piece connection. Sink-only packages need a
   * `piece:*` connection kind to hold their credentials even when no ingest
   * mapping names them.
   */
  describe('a piece a sink mapping names is a connection kind', () => {
    const sinkOnly = sinkPieceMappings();
    it.each([200, 401, 403, 500])('actually probes Salesforce API access: %s', async (status) => {
      const calls: string[] = [];
      const connector = createPieceConnector(pieceMapping('piece:salesforce'), {
        invoke: async (_mapping, invocation) => {
          calls.push(invocation.kind);
          if (invocation.kind === 'verify') return { ok: true, result: { valid: null }, store: {} };
          expect(invocation.name).toBe('custom_api_call');
          expect(invocation.propsValue).toMatchObject({
            method: 'GET',
            url: { url: '/services/data/v59.0/limits' },
            followRedirects: false,
          });
          return { ok: true, result: { status, body: {} }, store: {} };
        },
      });
      const result = await connector.verify({
        connectionId: 'c',
        ingestRunId: 'verify',
        config: connector.configSchema.parse({}),
        credentials: {
          access_token: 'test',
          instance_url: 'https://tenant.my.salesforce.com',
        },
        now: () => new Date().toISOString(),
      });
      // A 403 is the session accepted and this one resource refused.
      expect(result.ok).toBe(status === 200 || status === 403);
      expect(calls).toEqual(['verify', 'action']);
      if (status !== 200) expect(result.details.status).toBe(status);
      if (status === 403) {
        expect(result.details.limitsProbe).toBe('forbidden');
        expect(result.message.split('. ')[0]).toBe(
          'Salesforce accepted the credentials but refused the limits check',
        );
        expect(result.message).toContain('optional View Setup and Configuration permission');
        expect(result.message).toContain('Run sink verify to check object access.');
      }
    });

    it.each([
      [401, false],
      [403, true],
    ])('reads a thrown Salesforce %s from the probe the same way', async (status, ok) => {
      const connector = createPieceConnector(pieceMapping('piece:salesforce'), {
        invoke: async (_mapping, invocation) =>
          invocation.kind === 'verify'
            ? { ok: true, result: { valid: null }, store: {} }
            : { ok: false, error: 'http', httpStatus: status },
      });
      const result = await connector.verify({
        connectionId: 'c',
        ingestRunId: 'verify',
        config: connector.configSchema.parse({}),
        credentials: {
          access_token: 'test',
          instance_url: 'https://tenant.my.salesforce.com',
        },
        now: () => new Date().toISOString(),
      });
      expect(result.ok).toBe(ok);
      expect(result.details.status).toBe(status);
    });

    it('does not claim Google accepted credentials when the piece has no OAuth validator', async () => {
      const connector = createPieceConnector(pieceMapping('piece:google-sheets'), {
        invoke: async (_mapping, invocation) => {
          expect(invocation).toMatchObject({ kind: 'verify', authType: 'OAUTH2' });
          return { ok: true, result: { valid: null }, store: {} };
        },
      });
      const result = await connector.verify({
        connectionId: 'c',
        ingestRunId: 'verify',
        config: connector.configSchema.parse({}),
        credentials: { access_token: 'test' },
        now: () => new Date().toISOString(),
      });
      expect(result.ok).toBe(true);
      expect(result.message).toContain('Google credentials were not checked.');
    });

    it('is every write-only package, and not HubSpot, which is read as well', () => {
      expect(sinkOnly.map((m) => m.id).sort()).toEqual([
        'google-sheets',
        'postgres',
        's3',
        'salesforce',
        'snowflake',
      ]);
      // One installed copy of one piece: two mappings claiming a package is how
      // two pins for it come apart.
      expect(allPieceMappings().map((m) => m.id)).not.toContain('hubspot-sink');
      expect(allPieceMappings().filter((m) => m.piece.name.endsWith('piece-hubspot'))).toHaveLength(
        1,
      );
      for (const m of sinkOnly) expect(pieceMapping(`piece:${m.id}`).id).toBe(m.id);
    });

    it('carries the credential its setup descriptor names, and nothing beside it', async () => {
      const m = pieceMapping('piece:snowflake');
      // One connection serves member, organisation and activity mappings;
      // their table selectors are config, never additional piece credentials.
      expect(m.piece.setup.inputs.map((i) => i.name)).toEqual([
        'activities_table',
        'schema',
        'table',
        'organisations_table',
        'programmaticAccessToken',
        'account',
        'database',
        'warehouse',
        'role',
      ]);
      let auth: unknown;
      const connector = createPieceConnector(m, {
        invoke: async (_m, invocation) => {
          auth = invocation.auth;
          return { ok: true, result: { valid: true }, store: {} };
        },
      });
      const result = await connector.verify({
        connectionId: 'c',
        ingestRunId: 'r',
        config: connector.configSchema.parse({
          account: 'myorg-account1',
          database: 'COMMUNITY',
          warehouse: 'WH',
          activities_table: 'COMMUNITY_ACTIVITY',
        }),
        credentials: {
          programmaticAccessToken: 'pat',
          secret: 'the-inbound-gateway-secret',
          clientSecret: 'oauth-secret',
        },
        now: () => new Date().toISOString(),
      });
      expect(auth).toEqual({
        props: {
          account: 'myorg-account1',
          programmaticAccessToken: 'pat',
          database: 'COMMUNITY',
          warehouse: 'WH',
          role: 'PUBLIC',
        },
      });
      // The same rule the read direction has: a mapping names the
      // credentials its auth needs, and the rest of the vault record stays here.
      expect(JSON.stringify(auth)).not.toContain('the-inbound-gateway-secret');
      expect(JSON.stringify(auth)).not.toContain('oauth-secret');

      // And `verify` says which half of the product this connection is for,
      // rather than failing on a backfill recipe that does not exist.
      expect(result.ok).toBe(true);
      expect(result.message).toContain('sink-only');
      expect(result.details).toMatchObject({ sinkOnly: true, streams: [] });
    });

    it('refuses an ingest of a connection nothing ingests from', async () => {
      const m = pieceMapping('piece:s3');
      expect(isSinkOnlyPiece(m)).toBe(true);
      const connector = createPieceConnector(m, {
        invoke: async () => {
          throw new Error('a sink-only backfill must not reach the piece');
        },
      });
      await expect(
        connector.backfill(
          {
            connectionId: 'c',
            ingestRunId: 'r',
            config: connector.configSchema.parse({ bucket: 'community-export' }),
            credentials: { accessKeyId: 'k', secretAccessKey: 's' },
            now: () => new Date().toISOString(),
          },
          null,
        ),
      ).rejects.toThrow('sink-only');
    });

    it('is an ingest mapping in every other respect', () => {
      for (const m of sinkOnly) {
        // The pin, the licence review and the sandbox are the same code path a
        // read-direction piece takes — that is the whole point of turning a sink
        // header into a `PieceMapping` rather than writing a second installer.
        expect(m.piece.integrity).toMatch(/^sha512-/);
        expect(m.source_kind).toBe('generic');
        expect(m.piece.triggers).toEqual([]);
        expect(isSinkOnlyPiece(m)).toBe(true);
      }
      for (const m of pieceMappings()) expect(isSinkOnlyPiece(m)).toBe(false);
    });
  });

  it('loads only the reviewed sampled, pinned mappings with restricted provenance', () => {
    expect(pieceMappings().map((m) => m.id)).toEqual([
      'calendly',
      'hubspot',
      'posthog',
      'reddit',
      'typeform',
      'youtube',
      'zoom',
    ]);
    for (const m of pieceMappings()) {
      expect(runSamples(m)).toEqual([]);
      expect(m.source_kind).toBe('generic');
      expect(() => parseMapping(JSON.stringify({ ...m, samples: [] }), 'invalid.yaml')).toThrow();
    }
    expect(() => pieceMapping('unreviewed')).toThrow();
  });
  /**
   * `CUSTOM_AUTH` must receive only the credentials its mapping names. The
   * inbound gateway's `secret` authenticates deliveries for this connection
   * and must not be handed to the piece.
   */
  it.each([
    [{ apiKey: 'phx-personal-key', access_token: 'pha-unused' }, 'phx-personal-key'],
    [{ access_token: 'pha-oauth' }, 'pha-oauth'],
  ])(
    'gives a CUSTOM_AUTH piece only its declared credential fallback: %j',
    async (credentials, expected) => {
      const m = pieceMapping('posthog');
      let auth: unknown;
      const connector = createPieceConnector(m, {
        invoke: async (_m, invocation) => {
          auth = invocation.auth;
          return {
            ok: true,
            result: { status: 200, body: { results: [], next: null } },
            store: {},
          };
        },
      });
      await connector.backfill(
        {
          connectionId: 'c',
          ingestRunId: 'r',
          config: { enabled: true, projectId: '42', region: 'eu' },
          credentials: {
            ...credentials,
            secret: 'the-inbound-gateway-secret',
            clientId: 'oauth-client',
            clientSecret: 'oauth-secret',
            refreshToken: 'oauth-refresh',
          },
          now: () => new Date().toISOString(),
        },
        null,
      );
      expect(auth).toEqual({
        props: {
          personal_api_key: expected,
          project_id: '42',
          api_host: 'https://eu.posthog.com',
          ingestion_host: 'https://us.i.posthog.com',
        },
      });
      for (const leaked of [
        'the-inbound-gateway-secret',
        'oauth-client',
        'oauth-secret',
        'oauth-refresh',
      ])
        expect(JSON.stringify(auth)).not.toContain(leaked);
    },
  );
  /**
   * Every `url-query` mapping must declare its expected origin so the host
   * can validate next links without relying on a mapping-specific origin.
   */
  it('paginates a url-query recipe from the mapping, not from its id', async () => {
    const posthog = pieceMapping('posthog');
    const m = { ...structuredClone(posthog), id: 'another-url-query-source' };
    const recipe = m.piece.backfill[0];
    if (!recipe) throw new Error('missing recipe');
    let queryParams: unknown;
    const runtime = {
      invoke: async (_m: unknown, invocation: { propsValue: Record<string, unknown> }) => {
        queryParams = invocation.propsValue.queryParams;
        return {
          ok: true as const,
          result: { status: 200, body: { results: [], next: null } },
          store: {},
        };
      },
    };
    const ctx = {
      connectionId: 'c',
      ingestRunId: 'r',
      config: { enabled: true, projectId: '42', region: 'us' },
      credentials: { apiKey: 'k' },
      now: () => new Date().toISOString(),
    };
    const next = 'https://us.posthog.com/api/projects/42/persons/?offset=100';
    await expect(runRecipe(m, recipe, ctx, next, runtime)).resolves.toBeTruthy();
    expect(queryParams).toMatchObject({ offset: '100' });

    // The recipe's origin is still the only one a next link may name.
    await expect(
      runRecipe(
        m,
        recipe,
        ctx,
        'https://attacker.example/api/projects/42/persons/?offset=100',
        runtime,
      ),
    ).rejects.toThrow('Invalid piece pagination URL');
    // And it is the region the connection chose, not whichever the link claims.
    await expect(
      runRecipe(m, recipe, { ...ctx, config: { ...ctx.config, region: 'eu' } }, next, runtime),
    ).rejects.toThrow('Invalid piece pagination URL');
  });
  it('resumes contact pages and keeps imported fields unverified', async () => {
    const mapping = pieceMapping('hubspot');
    let calls = 0;
    const connector = createPieceConnector(mapping, {
      invoke: async (_m, invocation) => {
        calls++;
        expect(invocation.auth).not.toHaveProperty('client_secret');
        expect(invocation.propsValue.queryParams).toMatchObject(
          calls === 2 ? { after: 'next' } : { limit: 50 },
        );
        return {
          ok: true,
          result: {
            status: 200,
            body: {
              results: [mapping.samples[0]?.json],
              ...(calls === 1 ? { paging: { next: { after: 'next' } } } : {}),
            },
          },
          store: { page: calls },
        };
      },
    });
    const ctx = {
      connectionId: 'c',
      ingestRunId: 'r',
      config: { enabled: true },
      credentials: { access_token: 'secret', clientSecret: 'must-not-leave' },
      now: () => new Date().toISOString(),
    };
    const first = await connector.backfill(ctx, null);
    expect(first.nextCursor).toEqual({ step: 0, cursor: 'next', scope: expect.any(String) });
    expect(first.pieceStore).toEqual({ page: 1 });
    expect(first.fragments.length).toBeGreaterThan(0);
    expect(first.fragments.every((f) => f.verified === false && f.source === 'generic')).toBe(true);
    const second = await connector.backfill(ctx, first.nextCursor);
    expect(second.nextCursor).toEqual({ step: 1, scope: first.nextCursor?.scope });
    const third = await connector.backfill(ctx, second.nextCursor);
    expect(third.nextCursor).toBeNull();
    expect(third.fragments).toEqual([]);
  });
  it('carries rate limits and rejects hostile pagination URLs', async () => {
    const mapping = pieceMapping('posthog'),
      recipe = mapping.piece.backfill[0];
    if (!recipe) throw new Error('Missing recipe');
    const ctx = {
      connectionId: 'c',
      ingestRunId: 'r',
      config: { enabled: true, projectId: '1', region: 'us' },
      credentials: { apiKey: 'key' },
      now: () => new Date().toISOString(),
    };
    await expect(
      runRecipe(mapping, recipe, ctx, 'https://internal.test/secrets', {
        invoke: async () => {
          throw new Error('Must not invoke');
        },
      }),
    ).rejects.toThrow('pagination');
    await expect(
      runRecipe(mapping, recipe, ctx, null, {
        invoke: async () => ({ ok: false, error: 'rate_limit', retryAfterSeconds: 123 }),
      }),
    ).rejects.toMatchObject({ retryAfterSeconds: 123 });
  });
  it('refuses direct webhook calls and hydrates only a verified receipt', async () => {
    const mapping = pieceMapping('hubspot'),
      connector = createPieceConnector(mapping, {
        invoke: async () => ({
          ok: true,
          result: { status: 200, body: mapping.samples[0]?.json },
          store: {},
        }),
      });
    const ctx = {
      connectionId: 'c',
      ingestRunId: 'r',
      config: { enabled: true },
      credentials: { access_token: 'key' },
      now: () => new Date().toISOString(),
    };
    const req = {
      method: 'POST',
      url: 'https://example.org/webhooks/piece/c/secret',
      headers: {},
      rawBody: JSON.stringify([{ objectId: 1 }]),
    };
    await expect(connector.handleWebhook?.(ctx, req)).rejects.toThrow('gateway');
    const result = await connector.handleWebhook?.({ ...ctx, webhookVerified: true }, req);
    expect(result?.fragments.some((f) => f.value === 'ada@example.org')).toBe(true);
  });
});

/**
 * Every URL a reviewed recipe hands `custom_api_call`
 * is relative to the piece's own base, and a `{prop}` in its path is either a
 * pattern-checked config value or a fan-out parent id matched against an
 * anchored pattern — so no config value and no vendor response can point a call
 * at another host. The pinned bundles treat an absolute URL as a whole URL.
 */
describe('recipe URLs cannot be pointed elsewhere', () => {
  const recipes = (m: ReturnType<typeof pieceMappings>[number]) =>
    [...m.piece.backfill, ...m.piece.triggers.flatMap((t) => (t.recipe ? [t.recipe] : []))].flatMap(
      (r) => [
        r,
        ...(r.each ? [{ ...r.each.recipe, each: undefined }] : []),
        ...(r.follow ? [{ ...r.follow, each: undefined }] : []),
      ],
    );
  for (const m of pieceMappings())
    it(`${m.id}: every recipe URL is relative and every path value is checked`, () => {
      for (const recipe of recipes(m)) {
        if (recipe.action !== 'custom_api_call') continue;
        const url = String((recipe.props.url as { url?: unknown } | undefined)?.url ?? '');
        expect(url.startsWith('/'), `${m.id}: ${url}`).toBe(true);
        expect(url).not.toContain('://');
        for (const [, name] of url.matchAll(/\{([A-Za-z][A-Za-z0-9_]*)\}/g)) {
          if (name === 'ocmgr_parent') {
            expect(
              JSON.stringify(
                m.piece.backfill
                  .concat(m.piece.triggers.flatMap((t) => (t.recipe ? [t.recipe] : [])))
                  .filter((r) => r.each),
              ),
            ).toContain('id_pattern');
            continue;
          }
          const prop = m.piece.props[name as string];
          expect(prop?.pattern ?? prop?.values, `${m.id}: {${name}} has no pattern`).toBeDefined();
        }
      }
      for (const recipe of recipes(m))
        if (recipe.each) expect(recipe.each.id_pattern).toMatch(/^\^.*\$$/);
    });

  it('encodes a substituted value, so a slash or a scheme cannot escape its segment', async () => {
    const asked: string[] = [];
    const mapping = structuredClone(pieceMapping('reddit'));
    for (const recipe of mapping.piece.backfill) delete recipe.walk;
    const connector = createPieceConnector(mapping, {
      invoke: async (_m, invocation) => {
        asked.push(String((invocation.propsValue.url as { url: string }).url));
        return {
          ok: true,
          result: { status: 200, body: { data: { children: [], after: null } } },
          store: {},
        };
      },
    });
    // The schema refuses it first; the encoding is the second line.
    expect(() => connector.configSchema.parse({ subreddit: 'https://evil.example' })).toThrow();
    await connector.backfill(
      {
        connectionId: 'c',
        ingestRunId: 'r',
        config: { enabled: true, subreddit: 'a/../../b' },
        credentials: { access_token: 'k' },
        now: () => new Date().toISOString(),
      },
      null,
    );
    expect(asked).toEqual(['/r/a%2F..%2F..%2Fb/new']);
  });

  // The gateway refuses a piece connection's secret under 32
  // characters, so verify says so instead of reporting a healthy connection.
  it('verify names a gateway secret too short for the gateway to accept', async () => {
    let called = 0;
    const connector = createPieceConnector(pieceMapping('hubspot'), {
      invoke: async () => {
        called++;
        return { ok: true, result: { valid: true }, store: {} };
      },
    });
    const result = await connector.verify({
      connectionId: 'c',
      ingestRunId: 'r',
      config: connector.configSchema.parse({}),
      credentials: { access_token: 'k', secret: 'hubspot-webhook' },
      now: () => new Date().toISOString(),
    });
    expect(result).toMatchObject({ ok: false, message: expect.stringMatching(/shorter than 32/) });
    // The credential is still probed, and its verdict reported.
    expect(called).toBeGreaterThan(0);
    expect(result.details).toMatchObject({ gatewaySecret: 'too_short' });
  });

  // A connection with a short secret and a refused credential
  // reports both, not only the first one found.
  it('verify reports a refused credential beside a short gateway secret', async () => {
    const connector = createPieceConnector(pieceMapping('hubspot'), {
      invoke: async () => ({ ok: true, result: { valid: false }, store: {} }),
    });
    const result = await connector.verify({
      connectionId: 'c',
      ingestRunId: 'r',
      config: connector.configSchema.parse({}),
      credentials: { access_token: 'k', secret: 'hubspot-webhook' },
      now: () => new Date().toISOString(),
    });
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/shorter than 32/);
    expect(result.message).toMatch(/rejected these credentials/);
    expect(result.details).toMatchObject({ credentialsAccepted: false });
  });

  // PostgreSQL's piece says "invalid" for a wrong port or host as well.
  it('does not blame the credentials when a database cannot be reached', async () => {
    const connector = createPieceConnector(pieceMapping('postgres'), {
      invoke: async () => ({ ok: true, result: { valid: false }, store: {} }),
    });
    const result = await connector.verify({
      connectionId: 'c',
      ingestRunId: 'r',
      config: connector.configSchema.parse({ host: 'db.example.com', database: 'd' }),
      credentials: { username: 'u', password: 'p' },
      now: () => new Date().toISOString(),
    });
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/could not connect to the database.*host, port/);
  });

  it('refuses a dot segment as a substituted path value', async () => {
    for (const dots of ['.', '..'])
      expect(() => substitute({ url: '/r/{subreddit}/new' }, { subreddit: dots } as never)).toThrow(
        /dot segment/,
      );
    // Inside a longer value they are encoded with it and stay one segment.
    expect(substitute('/r/{subreddit}/new', { subreddit: 'a..b' } as never)).toBe('/r/a..b/new');
    // A query value is not a path segment, and the piece encodes it itself.
    expect(substitute('{subreddit}', { subreddit: '..' } as never, false)).toBe('..');
    const asked: string[] = [];
    const mapping = structuredClone(pieceMapping('reddit'));
    for (const recipe of mapping.piece.backfill) delete recipe.walk;
    const connector = createPieceConnector(mapping, {
      invoke: async (_m, invocation) => {
        asked.push(String((invocation.propsValue.url as { url: string }).url));
        return { ok: true, result: { status: 200, body: { data: { children: [] } } }, store: {} };
      },
    });
    await expect(
      connector.backfill(
        {
          connectionId: 'c',
          ingestRunId: 'r',
          config: { enabled: true, subreddit: '..' },
          credentials: { access_token: 'k' },
          now: () => new Date().toISOString(),
        },
        null,
      ),
    ).rejects.toThrow(/dot segment/);
    expect(asked).toEqual([]);
  });
});

it.each([
  [{ apiKey: 'personal', access_token: 'unused-oauth' }, 'personal'],
  [{ access_token: 'oauth' }, 'oauth'],
])('gives Calendly only its first available bearer token: %j', (credentials, expected) => {
  expect(
    authValue(pieceMapping('calendly'), {
      connectionId: 'c',
      ingestRunId: 'r',
      config: { enabled: true },
      now: () => new Date().toISOString(),
      credentials: {
        ...credentials,
        clientSecret: 'client-secret',
        webhookSigningKey: 'connection-key',
        secret: 'url-secret',
        refresh_token: 'refresh',
      },
    }),
  ).toBe(expected);
});
