import { createHmac, generateKeyPairSync, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { ConnectorContext } from '@ocmgr/core';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import {
  convertGitHubManifest,
  createGitHubAppAuth,
  GITHUB_APP_EVENTS,
  GITHUB_APP_PERMISSIONS,
  githubAppJwt,
  renderGitHubManifest,
  verifyGitHubSignature,
} from '../src/app.js';
import { GitHubConfig } from '../src/config.js';
import { createGitHubConnector } from '../src/index.js';
import { parseGitHubWebhook } from '../src/webhook.js';

const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const current = Date.parse('2026-09-10T00:00:00Z');
const ctx = (id = 'connection'): ConnectorContext<GitHubConfig> => ({
  connectionId: id,
  ingestRunId: 'run',
  config: GitHubConfig.parse({ org: 'example' }),
  credentials: { app_id: '123', pem, webhook_secret: 'hook' },
  now: () => new Date(current).toISOString(),
});
describe('GitHub App authentication', () => {
  it('signs RS256 JWT with bounded lifetime and key-verified issuer', () => {
    const jwt = githubAppJwt('123', pem, current);
    const [head, payload, signature] = jwt.split('.');
    expect(JSON.parse(Buffer.from(payload ?? '', 'base64url').toString())).toEqual({
      iss: '123',
      iat: Math.floor(current / 1000) - 60,
      exp: Math.floor(current / 1000) + 540,
    });
    expect(
      verify(
        'RSA-SHA256',
        Buffer.from(`${head}.${payload}`),
        keys.publicKey,
        Buffer.from(signature ?? '', 'base64url'),
      ),
    ).toBe(true);
  });
  it('renders the shipped least privilege manifest and covers streams', () => {
    const manifest = renderGitHubManifest('https://ocmgr.test', 'connection', 'example');
    expect(manifest.name).toBe('Datum for example');
    expect(manifest.redirect_url).toBe('https://ocmgr.test/connect/github/manifest');
    expect(
      JSON.parse(
        readFileSync(
          new URL('../../../../deploy/github-app-manifest.json', import.meta.url),
          'utf8',
        ),
      ).default_permissions,
    ).toEqual(GITHUB_APP_PERMISSIONS);
    const required = {
      members: 'members',
      stars: 'metadata',
      forks: 'metadata',
      issues: 'issues',
      comments: 'issues',
      review_comments: 'pull_requests',
      discussions: 'discussions',
      commits: 'contents',
    } as const;
    for (const permission of Object.values(required))
      expect(manifest.default_permissions[permission]).toBe('read');
    expect(() => renderGitHubManifest('http://ocmgr.test', 'c', 'org')).toThrow(/HTTPS/);
  });
  it('keeps shipped and rendered event subscriptions equal to the event constants', () => {
    const shipped = JSON.parse(
      readFileSync(new URL('../../../../deploy/github-app-manifest.json', import.meta.url), 'utf8'),
    );
    const rendered = renderGitHubManifest('https://ocmgr.test', 'connection', 'example');
    expect(shipped.default_events).toEqual(GITHUB_APP_EVENTS);
    expect(rendered.default_events).toEqual(GITHUB_APP_EVENTS);
    expect(new Set(GITHUB_APP_EVENTS).size).toBe(GITHUB_APP_EVENTS.length);
  });
  it('subscribes every parser event branch, excluding only non-activity lifecycle events', () => {
    // Read the actual parser comparisons rather than duplicating its subscribed list here.
    const source = ts.createSourceFile(
      'webhook.ts',
      readFileSync(new URL('../src/webhook.ts', import.meta.url), 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    const events = new Set<string>();
    const visit = (node: ts.Node) => {
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
      ) {
        for (const [identifier, literal] of [
          [node.left, node.right],
          [node.right, node.left],
        ] as const) {
          if (
            ts.isIdentifier(identifier) &&
            identifier.text === 'event' &&
            ts.isStringLiteral(literal)
          )
            events.add(literal.text);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    // These return without ingesting activity; they are not manifest subscriptions.
    const lifecycle = [
      'ping',
      'installation',
      'installation_repositories',
      'installation_target',
      'github_app_authorization',
    ];
    for (const event of lifecycle) {
      expect(events.has(event)).toBe(true);
      expect(GITHUB_APP_EVENTS).not.toContain(event);
      events.delete(event);
    }
    expect([...events].sort()).toEqual([...GITHUB_APP_EVENTS].sort());
  });
  it('bounds long app names while distinguishing organisations with the same prefix', () => {
    const boundary = renderGitHubManifest(
      'https://ocmgr.test',
      'connection',
      `${'a'.repeat(16)}🙂${'b'.repeat(12)}`,
    ).name;
    expect(boundary).toMatch(/^Datum for a{16}-[0-9a-f]{6}$/);
    const first = renderGitHubManifest('https://ocmgr.test', 'connection', 'a'.repeat(39)).name;
    const second = renderGitHubManifest(
      'https://ocmgr.test',
      'connection',
      `${'a'.repeat(38)}b`,
    ).name;
    expect(first).toHaveLength(34);
    expect(first).toMatch(/^Datum for /);
    expect(first).not.toBe(second);
  });
  it('converts once, preserves only expected credentials and builds a fixed install URL', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        id: 123,
        slug: 'ocmgr-example',
        client_id: 'client',
        client_secret: 'secret',
        webhook_secret: 'hook',
        pem,
        html_url: 'https://attacker.example',
      }),
    );
    const result = await convertGitHubManifest('code/fragment', fetcher);
    expect(String(fetcher.mock.calls[0]?.[0])).toContain('code%2Ffragment/conversions');
    expect(result.human_url).toBe('https://github.com/apps/ocmgr-example/installations/new');
    expect(result.credentials.pem).toBe(pem);
    expect(result.config).toEqual({ slug: 'ocmgr-example' });
  });
  it('caches expiring installation tokens per connection and checks permissions', async () => {
    let now = current;
    let mints = 0;
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      const jwt = new Headers(init?.headers).get('authorization')?.slice(7) ?? '';
      const [head, payload, signature] = jwt.split('.');
      expect(
        verify(
          'RSA-SHA256',
          Buffer.from(`${head}.${payload}`),
          keys.publicKey,
          Buffer.from(signature ?? '', 'base64url'),
        ),
      ).toBe(true);
      if (String(url).includes('/app/hook/deliveries')) return Response.json([]);
      if (String(url).endsWith('/app')) return Response.json({ id: 123 });
      if (String(url).includes('/app/installations?'))
        return Response.json([
          { id: 42, account: { login: 'example' }, permissions: GITHUB_APP_PERMISSIONS },
        ]);
      mints++;
      return Response.json({
        token: `installation-${mints}`,
        expires_at: new Date(now + 3_600_000).toISOString(),
      });
    });
    const auth = createGitHubAppAuth({ fetch: fetcher, now: () => now });
    expect(await auth.verify(ctx())).toMatchObject({
      ok: true,
      details: { auth: 'app', installationId: 42 },
    });
    expect(await auth.token(ctx())).toBe('installation-1');
    expect(await auth.token(ctx())).toBe('installation-1');
    expect(await auth.token(ctx('other'))).toBe('installation-2');
    now += 3_600_000;
    expect(await auth.token(ctx())).toBe('installation-3');
  });
  it('reads a configured installation directly instead of listing every installation', async () => {
    const paths: string[] = [];
    const fetcher = vi.fn<typeof fetch>(async (url) => {
      const path = new URL(String(url)).pathname + new URL(String(url)).search;
      paths.push(path);
      if (path === '/app/installations/101')
        return Response.json({
          id: 101,
          account: { login: 'EXAMPLE' },
          permissions: GITHUB_APP_PERMISSIONS,
        });
      return Response.json({
        token: 'direct',
        expires_at: new Date(current + 3_600_000).toISOString(),
      });
    });
    const auth = createGitHubAppAuth({ fetch: fetcher, now: () => current });
    await expect(
      auth.token({
        ...ctx(),
        config: GitHubConfig.parse({ org: 'example', installation_id: 101 }),
      }),
    ).resolves.toBe('direct');
    expect(paths).toEqual(['/app/installations/101', '/app/installations/101/access_tokens']);
  });
  it('refuses a configured installation in another organisation', async () => {
    const fetcher = vi.fn<typeof fetch>(async () =>
      Response.json({ id: 101, account: { login: 'elsewhere' }, permissions: {} }),
    );
    const auth = createGitHubAppAuth({ fetch: fetcher, now: () => current });
    await expect(
      auth.token({
        ...ctx(),
        config: GitHubConfig.parse({ org: 'example', installation_id: 101 }),
      }),
    ).rejects.toThrow('Install the GitHub App in example');
  });
  it.each(['repeated', 'distinct'] as const)(
    'bounds %s full installation pages with the setup hint',
    async (kind) => {
      let pages = 0;
      const fetcher = vi.fn<typeof fetch>(async () => {
        pages++;
        // A sentinel fails promptly if installation paging exceeds its bound.
        if (pages > 100) throw new Error('lookup exceeded page budget');
        return Response.json(
          Array.from({ length: 100 }, (_, i) => ({
            id: (kind === 'distinct' ? (pages - 1) * 100 : 0) + i + 1,
            account: { login: 'other' },
            permissions: GITHUB_APP_PERMISSIONS,
          })),
        );
      });
      const auth = createGitHubAppAuth({ fetch: fetcher, now: () => current });
      await expect(auth.token(ctx())).rejects.toThrow(
        'Install the GitHub App in example, then verify again',
      );
      expect(pages).toBe(100);
    },
  );
  it('rejects a malformed full installation page without requesting another', async () => {
    const fetcher = vi.fn<typeof fetch>(async () =>
      Response.json(Array.from({ length: 100 }, () => ({ id: 'invalid', secret: 'private' }))),
    );
    await expect(createGitHubAppAuth({ fetch: fetcher }).token(ctx())).rejects.toThrow(
      'GitHub returned invalid installations',
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('stops on a short unmatched page with the setup hint', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json([]));
    await expect(createGitHubAppAuth({ fetch: fetcher }).token(ctx())).rejects.toThrow(
      'Install the GitHub App in example, then verify again',
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('reports delivery failures for this installation without treating quiet as broken auth', async () => {
    const auth = createGitHubAppAuth({
      now: () => current,
      fetch: async (url) => {
        if (String(url).includes('/app/hook/deliveries'))
          return Response.json([
            {
              installation_id: 42,
              delivered_at: new Date(current - 1000).toISOString(),
              status_code: 500,
            },
            {
              installation_id: 99,
              delivered_at: new Date(current).toISOString(),
              status_code: 200,
            },
          ]);
        if (String(url).endsWith('/app')) return Response.json({ id: 123 });
        return Response.json([
          { id: 42, account: { login: 'example' }, permissions: GITHUB_APP_PERMISSIONS },
        ]);
      },
    });
    expect(await auth.verify(ctx())).toMatchObject({
      ok: true,
      details: {
        webhookDelivery: 'failing',
        lastWebhookDeliveryAt: new Date(current - 1000).toISOString(),
      },
    });
  });
  it('does not include unreadable provider bodies in conversion errors', async () => {
    await expect(
      convertGitHubManifest('secret-code', async () => new Response('private-key-partial-json')),
    ).rejects.toThrow('GitHub returned unreadable app data');
  });
  it('uses PAT compatibility without calling app endpoints', async () => {
    const fetcher = vi.fn<typeof fetch>();
    const auth = createGitHubAppAuth({ fetch: fetcher });
    expect(await auth.token({ ...ctx(), credentials: { token: 'pat' } })).toBe('pat');
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('rejects malformed credential responses without exposing the response', async () => {
    await expect(
      convertGitHubManifest('code', async () => Response.json({ client_secret: 'sensitive' })),
    ).rejects.toThrow('invalid app conversion');
  });
});
describe('GitHub signed webhook', () => {
  const delivery = (body: unknown, event = 'issues') => {
    const rawBody = JSON.stringify(body);
    return {
      method: 'POST',
      url: 'https://ocmgr.test',
      rawBody,
      headers: {
        'x-github-event': event,
        'x-hub-signature-256': `sha256=${createHmac('sha256', 'hook').update(rawBody).digest('hex')}`,
      },
    };
  };
  const issue = {
    action: 'opened',
    repository: {
      full_name: 'example/repo',
      owner: { login: 'example' },
      html_url: 'https://github.com/example/repo',
    },
    issue: {
      number: 3,
      created_at: new Date(current).toISOString(),
      html_url: 'https://github.com/example/repo/issues/3',
      user: { id: 5, login: 'ada', type: 'User' },
      title: 'Help',
      body: 'message must never persist',
    },
  };
  it.each(['ping', 'installation'])(
    'keeps %s lifecycle deliveries out of activity ingestion',
    async (event) => {
      await expect(parseGitHubWebhook(ctx(), delivery({}, event))).resolves.toEqual({
        fragments: [],
        activities: [],
      });
    },
  );
  const housekeeping: { event: string; payload: unknown }[] = JSON.parse(
    readFileSync(new URL('./fixtures/app-housekeeping.json', import.meta.url), 'utf8'),
  );
  it.each(housekeeping)(
    'acknowledges signed and replayed $event housekeeping without activity or provider calls: $payload.action',
    async ({ event, payload }) => {
      const fetch = vi.fn<typeof globalThis.fetch>();
      const connector = createGitHubConnector({ fetch });
      const context = {
        ...ctx(),
        config: GitHubConfig.parse({ org: 'lantern-labs', repos: ['lantern-labs/selected'] }),
      };
      const before = structuredClone(context.config);
      const request = delivery(payload, event);
      await expect(connector.handleWebhook?.(context, request)).resolves.toEqual({
        fragments: [],
        activities: [],
      });
      await expect(
        connector.handleWebhook?.(
          { ...context, credentials: {}, webhookVerified: true },
          { ...request, headers: { 'X-GitHub-Event': event } },
        ),
      ).resolves.toEqual({ fragments: [], activities: [] });
      await expect(
        connector.handleWebhook?.(context, {
          ...request,
          headers: { ...request.headers, 'x-hub-signature-256': 'sha256=invalid' },
        }),
      ).rejects.toThrow('signature');
      expect(context.config).toEqual(before);
      expect(fetch).not.toHaveBeenCalled();
    },
  );
  it('verifies raw bodies and per-connection secret before parsing', async () => {
    const request = delivery(issue);
    expect(
      verifyGitHubSignature(
        Buffer.from(request.rawBody),
        request.headers['x-hub-signature-256'],
        'hook',
      ),
    ).toBe(true);
    await expect(
      parseGitHubWebhook({ ...ctx(), credentials: { webhook_secret: 'other' } }, request),
    ).rejects.toThrow(/signature/);
    await expect(
      parseGitHubWebhook(ctx(), { ...request, rawBody: `${request.rawBody} ` }),
    ).rejects.toThrow(/signature/);
  });
  it('exposes a network-free shared intake verifier and retains org checks on trusted replay', async () => {
    const fetch = vi.fn(async () => {
      throw new Error('Verifier must not fetch');
    });
    const connector = createGitHubConnector({ fetch });
    const request = delivery(issue);
    expect(connector.durableState).toBe(true);
    expect(() => connector.verifyWebhook?.(ctx(), request)).not.toThrow();
    expect(() =>
      connector.verifyWebhook?.(ctx(), { ...request, rawBody: `${request.rawBody} ` }),
    ).toThrow('signature');
    expect(() => connector.verifyWebhook?.(ctx(), { ...request, method: 'GET' })).toThrow(
      'signature',
    );
    expect(fetch).not.toHaveBeenCalled();
    const trusted = { ...ctx(), webhookVerified: true, credentials: {} };
    const storedRequest = { ...request, headers: { 'X-GitHub-Event': 'issues' } };
    expect((await connector.handleWebhook?.(trusted, storedRequest))?.activities).toHaveLength(1);
    await expect(
      connector.handleWebhook?.(
        { ...trusted, config: GitHubConfig.parse({ org: 'other' }) },
        storedRequest,
      ),
    ).rejects.toThrow('organisation');
    expect(fetch).not.toHaveBeenCalled();
  });
  it('preserves review reply roots in signed webhook deliveries', async () => {
    const body = {
      repository: issue.repository,
      action: 'created',
      pull_request: { number: 3 },
      comment: {
        id: 12,
        in_reply_to_id: 10,
        user: { id: 5, login: 'ada', type: 'User' },
        created_at: new Date(current).toISOString(),
        html_url: 'https://github.com/example/repo/pull/3#discussion_r12',
      },
    };
    const result = await parseGitHubWebhook(ctx(), delivery(body, 'pull_request_review_comment'));
    expect(result.activities[0]).toMatchObject({
      externalId: 'review_comment:example/repo:12',
      payload: { repo: 'example/repo', number: 3, in_reply_to_id: 10 },
    });
  });
  it.each([null, 11])('keys discussion comments like backfill (parent: %s)', async (parentId) => {
    const body = {
      repository: issue.repository,
      action: 'created',
      discussion: { number: 10 },
      comment: {
        id: 123,
        node_id: 'DC_1',
        parent_id: parentId,
        user: { id: 1001, login: 'alice', type: 'User' },
        created_at: '2026-02-02T08:00:00Z',
        html_url: 'https://github.com/example/repo/discussions/10#discussioncomment-1',
        body: 'Transient discussion response',
      },
    };
    const result = await parseGitHubWebhook(ctx(), delivery(body, 'discussion_comment'));
    expect(result.activities).toHaveLength(1);
    expect(result.activities[0]).toMatchObject({
      externalId: 'discussion_comment:example/repo:DC_1',
      identityExternalId: '1001',
      type: 'comment',
      payload: { repo: 'example/repo', discussion: 10, networkVisibility: 'restricted' },
      body: body.comment.body,
    });
    expect(result.activities[0]?.payload).not.toHaveProperty('body');
    expect(result.activities[0]?.context?.response).toEqual(
      parentId === null
        ? { kind: 'root_response', targetContentKey: 'discussion:example/repo#10' }
        : undefined,
    );
    expect(
      (
        await parseGitHubWebhook(
          ctx(),
          delivery({ ...body, action: 'edited' }, 'discussion_comment'),
        )
      ).activities,
    ).toEqual([]);
    expect(
      (
        await parseGitHubWebhook(
          ctx(),
          delivery(
            { ...body, comment: { ...body.comment, node_id: undefined } },
            'discussion_comment',
          ),
        )
      ).activities,
    ).toEqual([]);
  });
  it('accepts a signed issue with no seconds in its creation time', async () => {
    const result = await parseGitHubWebhook(
      ctx(),
      delivery({ ...issue, issue: { ...issue.issue, created_at: '2026-02-20T09:10Z' } }),
    );
    expect(result.activities).toMatchObject([
      { externalId: 'issue:example/repo#3', occurredAt: '2026-02-20T09:10:00.000Z' },
    ]);
  });
  it('matches backfill activity keys, preserves provenance, excludes body', async () => {
    const result = await parseGitHubWebhook(ctx(), delivery(issue));
    expect(result.activities[0]).toMatchObject({
      externalId: 'issue:example/repo#3',
      identityExternalId: '5',
      type: 'issue',
    });
    expect(result.activities[0]?.body !== undefined).toBe(true);
    expect(
      JSON.stringify(result.activities.map((a) => a.payload)).includes(
        'message must never persist',
      ),
    ).toBe(false);
    expect(
      result.fragments.every((f) => f.ingestRunId === 'run' && f.connectionId === 'connection'),
    ).toBe(true);
  });
  it('rejects another organisation and resolves push author rather than pusher', async () => {
    await expect(
      parseGitHubWebhook(
        { ...ctx(), config: GitHubConfig.parse({ org: 'other' }) },
        delivery(issue),
      ),
    ).rejects.toThrow(/organisation/);
    const sha = 'a'.repeat(40);
    const result = await parseGitHubWebhook(
      ctx(),
      delivery(
        { ...issue, commits: [{ id: sha, url: `https://github.com/example/repo/commit/${sha}` }] },
        'push',
      ),
      async () => ({
        user: { id: 7, login: 'author' },
        name: 'Author',
        email: 'author@example.test',
        date: new Date(current).toISOString(),
      }),
    );
    expect(result.activities[0]?.identityExternalId).toBe('7');
    expect(result.activities[0]?.externalId).toBe(`commit:${sha}`);
  });
  it('keeps author observations when the commit lookup supplies no date', async () => {
    const sha = 'a'.repeat(40);
    const connector = createGitHubConnector({
      fetch: async () =>
        Response.json({
          author: null,
          commit: { author: { name: 'Ada', email: 'ada@example.test' } },
        }),
    });
    const result = await connector.handleWebhook?.(
      { ...ctx(), credentials: { token: 'token', webhook_secret: 'hook' } },
      delivery(
        { ...issue, commits: [{ id: sha, url: `https://github.com/example/repo/commit/${sha}` }] },
        'push',
      ),
    );
    expect(result?.activities).toEqual([]);
    expect(result?.fragments).toContainEqual(
      expect.objectContaining({
        field: 'commit_email',
        value: 'ada@example.test',
        observedAt: ctx().now(),
      }),
    );
  });
  it('skips only the wrongly dated commit and its author fields in a push', async () => {
    const bad = 'a'.repeat(40);
    const good = 'b'.repeat(40);
    const commits = [bad, good].map((id) => ({
      id,
      url: `https://github.com/example/repo/commit/${id}`,
    }));
    const log = vi.fn();
    const result = await parseGitHubWebhook(
      { ...ctx(), log },
      delivery({ ...issue, commits }, 'push'),
      async (_repo, sha) => ({
        user: null,
        name: 'Author',
        email: '123+author@users.noreply.github.com',
        date: sha === bad ? '2026-02-30T09:10:11Z' : '2026-02-28T14:40:11.123456+05:30',
      }),
    );
    expect(log).toHaveBeenCalledWith(expect.stringContaining('skipped commit'), {
      externalId: `commit:${bad}`,
    });
    expect(result.activities).toMatchObject([
      { externalId: `commit:${good}`, occurredAt: '2026-02-28T09:10:11.123456Z' },
    ]);
    expect(result.fragments.length).toBeGreaterThan(0);
    expect(result.fragments.every((f) => f.originActivityExternalId === `commit:${good}`)).toBe(
      true,
    );
  });
  it.each([
    ['123+former@users.noreply.github.com', 'noreply:123+former'],
    ['former@users.noreply.github.com', 'login:former'],
  ])('keeps an unattached push author provisional for %s', async (email, provisional) => {
    const sha = 'b'.repeat(40);
    const result = await parseGitHubWebhook(
      ctx(),
      delivery(
        {
          ...issue,
          commits: [{ id: sha, url: `https://github.com/example/repo/commit/${sha}` }],
        },
        'push',
      ),
      async () => ({
        user: null,
        name: 'Git Author',
        email,
        date: new Date(current).toISOString(),
      }),
    );
    expect(result.activities[0]?.identityExternalId).toBe(provisional);
    expect(result.fragments.map((f) => f.field).sort()).toEqual(['name', 'xref_mention']);
    expect(result.fragments.every((f) => f.originActivityExternalId === `commit:${sha}`)).toBe(
      true,
    );
  });
  it('verify reports app auth without calling token-only GET /user', async () => {
    const connector = createGitHubConnector({
      fetch: async (url) =>
        String(url).endsWith('/app')
          ? Response.json({ id: 123 })
          : Response.json([
              { id: 42, account: { login: 'example' }, permissions: GITHUB_APP_PERMISSIONS },
            ]),
    });
    expect(await connector.verify(ctx())).toMatchObject({ ok: true, details: { auth: 'app' } });
  });
});
