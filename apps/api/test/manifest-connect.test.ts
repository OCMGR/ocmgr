import { createHmac, generateKeyPairSync, randomBytes } from 'node:crypto';
import { githubConnector } from '@ocmgr/connector-github';
import { slackApiConnector } from '@ocmgr/connector-slack';
import { schema } from '@ocmgr/db';
import {
  createConnection,
  markInboundDispatched,
  processInbound,
  readCredentials,
  setCredentials,
} from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { nativeInboundPrepare } from '../src/native-webhooks.js';
import { parseTrustProxy } from '../src/trusted-proxy.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

// Native connectors use undici through the real policy transport; keep its
// enforcement and bounded response readers while replacing only network I/O.
vi.mock('@ocmgr/egress', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ocmgr/egress')>();
  return {
    ...actual,
    policyFetch: (...args: Parameters<typeof fetch>) =>
      actual.egressFetch(actual.egressPolicy(), globalThis.fetch)(...args),
    // Connector clients use the kind-labelled variant (ADR 0052 egress metrics).
    fetchForKind:
      (kind: string) =>
      (...args: Parameters<typeof fetch>) =>
        actual.egressFetch(actual.egressPolicy(), globalThis.fetch, { kind })(...args),
  };
});

describe.skipIf(databaseUrl() === null)(
  'native app manifest browser flows and signed hooks',
  () => {
    let h: ApiHarness;
    let owner: string[];
    let foreign: string[];
    let github: string;
    let slack: string;
    const provider = vi.fn<typeof fetch>();
    const onNativeIngest = vi
      .fn<
        (result: {
          workspaceId: string;
          connectionId: string;
          insertedActivityIds: readonly string[];
          createdIdentityIds: readonly string[];
        }) => Promise<void>
      >()
      .mockResolvedValue(undefined);
    const now = Date.parse('2026-09-10T00:00:00Z');
    const pem = generateKeyPairSync('rsa', { modulusLength: 2048 })
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    beforeAll(async () => {
      vi.stubEnv('OCMGR_MASTER_KEYS', `manifest:${randomBytes(32).toString('base64')}`);
      vi.stubGlobal('fetch', provider);
      h = await apiHarness({
        oauthRelay: { origin: 'https://login.ocmgr.com', slug: 'acme' },
        auth: true,
        now: () => new Date(now),
        // A deterministic queue stand-in: processing begins only after the receipt commits.
        enqueueInbound: async (workspaceId, id) => {
          const result = await processInbound(
            h.t.db,
            workspaceId,
            id,
            nativeInboundPrepare(h.t.db),
          );
          if (!result) return;
          if (result.activityIds.length || result.identityIds.length)
            await onNativeIngest({
              workspaceId,
              connectionId: result.connectionId,
              insertedActivityIds: result.activityIds,
              createdIdentityIds: result.identityIds,
            });
          await h.t.db.tenant(workspaceId, (tx) => markInboundDispatched(tx, id));
        },
        trustProxy: parseTrustProxy('1'),
      });
      owner = (await h.signIn?.('manifest-owner@example.test', { role: 'owner' })) ?? [];
      const ws = await h.workspace?.('Other manifest workspace');
      if (!ws) throw new Error('missing other workspace');
      foreign =
        (await h.signIn?.('manifest-other@example.test', { role: 'owner', workspaceId: ws })) ?? [];
      github = (
        await h.t.db.tenant(h.workspaceId, (tx) =>
          createConnection(
            tx,
            { kind: 'github', config: { org: 'example' } },
            githubConnector as never,
          ),
        )
      ).id;
      slack = (
        await h.t.db.tenant(h.workspaceId, (tx) =>
          createConnection(
            tx,
            {
              kind: 'slack',
              config: { pacing: 0 },
              credentials: { configToken: 'configuration-token' },
            },
            slackApiConnector as never,
          ),
        )
      ).id;
    });
    beforeEach(() => {
      provider.mockReset();
      onNativeIngest.mockClear();
    });
    afterAll(async () => {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await h?.close();
    });
    async function githubState() {
      const response = await h.request(`/connect/github/start?connection=${github}`, {
        cookies: owner,
      });
      expect(response.status).toBe(200);
      const text = await response.text();
      return /state=([A-Za-z0-9_-]{43})/.exec(text)?.[1] ?? '';
    }
    it('requires session auth and rejects cross-site starts', async () => {
      for (const path of [
        `/connect/github/start?connection=${github}`,
        '/connect/github/manifest?code=c&state=s',
        `/connect/slack/start?connection=${slack}`,
        '/connect/slack/callback?code=c&state=s',
      ]) {
        expect((await h.request(path, { token: h.adminToken })).status).toBe(401);
        expect((await h.request(path, { token: null })).status).toBe(401);
      }
      expect(
        (
          await h.request(`/connect/github/start?connection=${github}`, {
            cookies: owner,
            origin: 'https://evil.test',
            headers: { 'sec-fetch-site': 'cross-site' },
          })
        ).status,
      ).toBe(403);
      expect(provider).not.toHaveBeenCalled();
      expect(onNativeIngest).not.toHaveBeenCalled();
    });
    it.each(['github', 'slack'] as const)(
      'refuses HEAD before creating a %s manifest attempt',
      async (kind) => {
        const before = await h.t.db.tenant(h.workspaceId, (tx) =>
          tx.select().from(schema.oauthStates),
        );
        const response = await h.request(
          `/connect/${kind}/start?connection=${kind === 'github' ? github : slack}`,
          { method: 'HEAD', cookies: owner },
        );
        expect(
          await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.oauthStates)),
        ).toEqual(before);
        expect(response.status).toBe(405);
        expect(response.headers.get('allow')).toBe('GET');
        expect(provider).not.toHaveBeenCalled();
      },
    );
    it.each(['github', 'slack'] as const)(
      'refuses HEAD without consuming the %s callback attempt',
      async (kind) => {
        let state: string;
        if (kind === 'github') state = await githubState();
        else {
          const connection = await h.t.db.tenant(h.workspaceId, (tx) =>
            createConnection(
              tx,
              {
                kind: 'slack',
                config: { pacing: 0 },
                credentials: { clientId: 'head-client', clientSecret: 'head-secret' },
              },
              slackApiConnector as never,
            ),
          );
          const start = await h.request(`/connect/slack/start?connection=${connection.id}`, {
            cookies: owner,
          });
          expect(start.status).toBe(302);
          state = new URL(start.headers.get('location') as string).searchParams.get('state') ?? '';
        }
        const path = `/connect/${kind}/${kind === 'github' ? 'manifest' : 'callback'}?state=${state}&error=access_denied`;
        const before = await h.t.db.tenant(h.workspaceId, (tx) =>
          tx.select().from(schema.oauthStates),
        );
        const head = await h.request(path, { method: 'HEAD', cookies: owner });
        expect(
          await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.oauthStates)),
        ).toEqual(before);
        expect(head.status).toBe(405);
        expect(head.headers.get('allow')).toBe('GET');
        const get = await h.request(path, { cookies: owner });
        expect(get.status).toBe(302);
        expect(get.headers.get('location')).toContain('error=access_denied');
        expect((await h.request(path, { cookies: owner })).status).toBe(404);
        expect(provider).not.toHaveBeenCalled();
      },
    );
    it.each([
      ['foreign Origin only', 'https://evil.test', undefined, false],
      ['null Origin', 'null', undefined, false],
      ['malformed Origin', 'not-an-origin', undefined, false],
      ['foreign Origin with same-origin metadata', 'https://evil.test', 'same-origin', false],
      ['cross-site metadata', null, 'cross-site', false],
      ['same-site metadata with matching Origin', 'https://ocmgr.test', 'same-site', false],
      ['matching Origin only', 'https://ocmgr.test', undefined, true],
      ['same-origin metadata', null, 'same-origin', true],
      ['direct navigation', null, 'none', true],
      ['no browser headers', null, undefined, true],
    ] as const)('start guard: %s', async (_label, origin, site, allowed) => {
      for (const [kind, id] of [
        ['github', github],
        ['slack', slack],
      ]) {
        const before = await h.t.db.tenant(h.workspaceId, (tx) =>
          tx.select().from(schema.oauthStates),
        );
        const response = await h.request(`/connect/${kind}/start?connection=${id}`, {
          cookies: owner,
          origin,
          headers: site ? { 'sec-fetch-site': site } : {},
        });
        expect(response.status).toBe(allowed ? 200 : 403);
        const after = await h.t.db.tenant(h.workspaceId, (tx) =>
          tx.select().from(schema.oauthStates),
        );
        expect(after.length - before.length).toBe(allowed ? 1 : 0);
      }
      if (!allowed) {
        expect(
          (
            await h.request('/connect/slack/manifest', {
              cookies: owner,
              method: 'POST',
              origin,
              headers: site ? { 'sec-fetch-site': site } : {},
              body: 'state=unused',
            })
          ).status,
        ).toBe(403);
      }
      expect(provider).not.toHaveBeenCalled();
    });
    it('rejects tampered/foreign state, converts exactly once and encrypts credentials', async () => {
      const state = await githubState();
      expect(state).toHaveLength(43);
      expect(
        (await h.request(`/connect/github/manifest?code=c&state=${state}`, { cookies: foreign }))
          .status,
      ).toBe(404);
      expect(
        (await h.request('/connect/github/manifest?code=c&state=tampered', { cookies: owner }))
          .status,
      ).toBe(404);
      expect(provider).not.toHaveBeenCalled();
      expect(onNativeIngest).not.toHaveBeenCalled();
      provider.mockResolvedValue(
        Response.json({
          id: 123,
          slug: 'ocmgr-example',
          client_id: 'client',
          client_secret: 'github-secret',
          webhook_secret: 'github-hook',
          pem,
        }),
      );
      const response = await h.request(`/connect/github/manifest?code=code&state=${state}`, {
        cookies: owner,
        origin: 'https://github.com',
        headers: { 'sec-fetch-site': 'cross-site' },
      });
      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe(
        'https://github.com/apps/ocmgr-example/installations/new',
      );
      expect((await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, github))).pem).toBe(
        pem,
      );
      const [row] = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.select().from(schema.connections).where(eq(schema.connections.id, github)),
      );
      expect(row?.credentialsEnc?.includes(Buffer.from(pem))).toBe(false);
      expect(
        (await h.request(`/connect/github/manifest?code=code&state=${state}`, { cookies: owner }))
          .status,
      ).toBe(404);
      expect(provider).toHaveBeenCalledTimes(1);
    });
    it.each(['config', 'credentials'] as const)(
      'canonical binding keeps manifest %s changes conflicting before and during conversion',
      async (field) => {
        for (const timing of ['before', 'during']) {
          provider.mockClear();
          const row = await h.t.db.tenant(h.workspaceId, (tx) =>
            createConnection(
              tx,
              {
                kind: 'github',
                config: { org: 'binding-test' },
                credentials: { token: 'legacy-token', client_id: 'client' },
              },
              githubConnector as never,
            ),
          );
          const start = await h.request(`/connect/github/start?connection=${row.id}`, {
            cookies: owner,
          });
          expect(start.status).toBe(200);
          const state = /state=([A-Za-z0-9_-]{43})/.exec(await start.text())?.[1];
          expect(state).toHaveLength(43);
          const change = () =>
            h.t.db.tenant(h.workspaceId, async (tx) => {
              if (field === 'config')
                await tx
                  .update(schema.connections)
                  .set({ config: { ...row.config, org: 'different-org' } })
                  .where(eq(schema.connections.id, row.id));
              else {
                const credentials = await readCredentials(tx, row.id);
                // Manifest bindings include ALL credentials, unlike generic OAuth app bindings.
                await setCredentials(tx, row.id, { ...credentials, token: 'replacement-token' });
              }
            });
          if (timing === 'before') await change();
          else
            provider.mockImplementationOnce(async () => {
              await change();
              return Response.json({
                id: 123,
                slug: 'binding-test',
                client_id: 'new-client',
                client_secret: 'new-secret',
                webhook_secret: 'new-hook',
                pem,
              });
            });
          const response = await h.request(`/connect/github/manifest?code=code&state=${state}`, {
            cookies: owner,
            origin: 'https://github.com',
            headers: { 'sec-fetch-site': 'cross-site' },
          });
          expect(response.status).toBe(409);
          expect(provider).toHaveBeenCalledTimes(timing === 'before' ? 0 : 1);
          expect(
            (await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, row.id))).client_id,
          ).toBe('client');
        }
      },
    );
    it('canonical binding accepts reordered manifest credentials', async () => {
      const row = await h.t.db.tenant(h.workspaceId, (tx) =>
        createConnection(
          tx,
          {
            kind: 'github',
            config: { org: 'binding-order' },
            credentials: { token: 'legacy-token', client_id: 'client' },
          },
          githubConnector as never,
        ),
      );
      const start = await h.request(`/connect/github/start?connection=${row.id}`, {
        cookies: owner,
      });
      expect(start.status).toBe(200);
      const state = /state=([A-Za-z0-9_-]{43})/.exec(await start.text())?.[1];
      expect(state).toHaveLength(43);
      await h.t.db.tenant(h.workspaceId, (tx) =>
        setCredentials(tx, row.id, {
          client_id: 'client',
          token: 'legacy-token',
        }),
      );
      provider.mockResolvedValueOnce(
        Response.json({
          id: 123,
          slug: 'binding-order',
          client_id: 'new-client',
          client_secret: 'new-secret',
          webhook_secret: 'new-hook',
          pem,
        }),
      );
      const response = await h.request(`/connect/github/manifest?code=code&state=${state}`, {
        cookies: owner,
        origin: 'https://github.com',
        headers: { 'sec-fetch-site': 'cross-site' },
      });
      expect(response.status).toBe(302);
      expect(provider).toHaveBeenCalledTimes(1);
    });
    it('spends a denied attempt on the fixed settings page and writes nothing', async () => {
      // A workspace owner who cancels at the provider must land back in
      // Settings, not on a raw 400. The target is fixed and the provider's own
      // words never reach the page — only `access_denied` or `provider_error`.
      for (const [path, query] of [
        ['/connect/github/manifest', 'error=access_denied'],
        ['/connect/github/manifest', 'error=<script>&error_description=trust+me'],
      ] as const) {
        const state = await githubState();
        const response = await h.request(`${path}?state=${state}&${query}`, {
          cookies: owner,
          origin: 'https://github.com',
          headers: { 'sec-fetch-site': 'cross-site' },
        });
        expect(response.status).toBe(302);
        const location = new URL(response.headers.get('location') as string);
        expect(location.pathname).toBe('/sources');
        expect(location.searchParams.get('error')).toBe(
          query.startsWith('error=access_denied') ? 'access_denied' : 'provider_error',
        );
        expect(location.searchParams.get('connected')).toBeNull();
        expect(provider).not.toHaveBeenCalled();
        // The attempt is spent: a denial is not a state a replay can reuse.
        expect(
          (await h.request(`${path}?state=${state}&code=code`, { cookies: owner })).status,
        ).toBe(404);
      }
      expect(provider).not.toHaveBeenCalled();
    });
    it('records the trusted-proxy caller on every app-creation audit row', async () => {
      const updatesBefore = (
        await h.t.db.tenant(h.workspaceId, (tx) =>
          tx
            .select({ id: schema.auditEvents.id })
            .from(schema.auditEvents)
            .where(eq(schema.auditEvents.action, 'connection.updated')),
        )
      ).map((row) => row.id);
      const state = await githubState();
      provider.mockResolvedValue(
        Response.json({
          id: 321,
          slug: 'ocmgr-audited',
          client_id: 'client',
          client_secret: 'github-secret',
          webhook_secret: 'github-hook',
          pem,
        }),
      );
      expect(
        (
          await h.request(`/connect/github/manifest?code=code&state=${state}`, {
            cookies: owner,
            origin: 'https://github.com',
            headers: { 'sec-fetch-site': 'cross-site', 'x-forwarded-for': '203.0.113.9' },
          })
        ).status,
      ).toBe(302);
      const events = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx
          .select()
          .from(schema.auditEvents)
          .where(eq(schema.auditEvents.action, 'connection.app_created')),
      );
      expect(events.some((event) => event.subjects.clientIp === '203.0.113.9')).toBe(true);
      // The config the manifest stores is an edit by the person
      // who completed it, not by the system.
      const updated = (
        await h.t.db.tenant(h.workspaceId, (tx) =>
          tx
            .select()
            .from(schema.auditEvents)
            .where(eq(schema.auditEvents.action, 'connection.updated')),
        )
      ).filter((row) => !updatesBefore.includes(row.id));
      expect(updated).toHaveLength(1);
      for (const event of updated) {
        expect(event.actorType).toBe('user');
        expect(event.actorId).toBe(events[0]?.actorId);
        expect(event.actorId).toBeTruthy();
      }
    });
    it('pins only a current installation after signature validation and refuses historical replay', async () => {
      let activeInstallation = 42;
      provider.mockImplementation(async (url) => {
        if (String(url) !== `https://api.github.com/app/installations/${activeInstallation}`)
          return new Response('', { status: 404 });
        return Response.json({
          id: activeInstallation,
          account: { login: 'example' },
          permissions: {},
          suspended_at: null,
        });
      });
      const raw = JSON.stringify({
        action: 'created',
        installation: { id: 42, account: { login: 'example' } },
      });
      const headers = {
        'x-github-event': 'installation',
        'x-hub-signature-256': `sha256=${createHmac('sha256', 'github-hook').update(raw).digest('hex')}`,
      };
      expect(
        (
          await h.request(`/webhooks/github/${github}`, {
            method: 'POST',
            token: null,
            body: raw,
            headers: { ...headers, 'x-hub-signature-256': `sha256=${'0'.repeat(64)}` },
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await h.request(`/webhooks/github/${github}`, {
            method: 'POST',
            token: null,
            body: raw,
            headers,
          })
        ).status,
      ).toBe(202);
      const [row] = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.select().from(schema.connections).where(eq(schema.connections.id, github)),
      );
      expect(row?.config.installation_id).toBe(42);
      activeInstallation = 43;
      const currentRaw = JSON.stringify({
        action: 'created',
        installation: { id: 43, account: { login: 'example' } },
      });
      expect(
        (
          await h.request(`/webhooks/github/${github}`, {
            method: 'POST',
            token: null,
            body: currentRaw,
            headers: {
              'x-github-event': 'installation',
              'x-hub-signature-256': `sha256=${createHmac('sha256', 'github-hook').update(currentRaw).digest('hex')}`,
            },
          })
        ).status,
      ).toBe(202);
      expect(
        (
          await h.request(`/webhooks/github/${github}`, {
            method: 'POST',
            token: null,
            body: raw,
            headers,
          })
        ).status,
      ).toBe(202);
      const [afterReplay] = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.select().from(schema.connections).where(eq(schema.connections.id, github)),
      );
      expect(afterReplay?.config.installation_id).toBe(43);
    });
    it('commits Slack signing secret before URL verification and installs only a bot token', async () => {
      const start = await h.request(`/connect/slack/start?connection=${slack}`, { cookies: owner });
      expect(start.status).toBe(200);
      const state = /name="state" value="([^"]+)"/.exec(await start.text())?.[1] ?? '';
      provider.mockImplementation(async (url, init) => {
        const manifest = JSON.parse(
          (init?.body as URLSearchParams | undefined)?.get('manifest') ?? '{}',
        );
        if (String(url).endsWith('/apps.manifest.create')) {
          expect(manifest.settings.event_subscriptions).toBeUndefined();
          return Response.json({
            ok: true,
            app_id: 'A123',
            credentials: {
              client_id: 'slack-client',
              client_secret: 'slack-secret',
              verification_token: 'unused',
              signing_secret: 'slack-hook',
            },
          });
        }
        const credentials = await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, slack));
        expect(credentials.signingSecret).toBe('slack-hook');
        expect(credentials.configToken).toBeUndefined();
        const raw = JSON.stringify({ type: 'url_verification', challenge: 'verified' });
        const timestamp = String(Math.floor(now / 1000));
        const signature = `v0=${createHmac('sha256', 'slack-hook').update(`v0:${timestamp}:${raw}`).digest('hex')}`;
        const verification = await h.request(`/webhooks/slack/${slack}`, {
          method: 'POST',
          token: null,
          body: raw,
          headers: { 'x-slack-signature': signature, 'x-slack-request-timestamp': timestamp },
        });
        expect(verification.status).toBe(200);
        expect(await verification.text()).toContain('verified');
        return Response.json({ ok: true });
      });
      const created = await h.request('/connect/slack/manifest', {
        method: 'POST',
        cookies: owner,
        body: new URLSearchParams({ state }),
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
      });
      expect(created.status).toBe(303);
      expect(provider).toHaveBeenCalledTimes(2);
      await h.t.db.tenant(h.workspaceId, async (tx) => {
        const current = await readCredentials(tx, slack);
        await setCredentials(tx, slack, {
          ...current,
          token: 'xoxb-old',
          accessToken: 'xoxb-stale',
        });
      });
      const install = await h.request(`/connect/slack/start?connection=${slack}`, {
        cookies: owner,
      });
      expect(install.status).toBe(302);
      const location = new URL(install.headers.get('location') ?? '');
      const oauthState = location.searchParams.get('state') ?? '';
      expect(location.searchParams.get('scope')).toContain('users:read,users:read.email');
      provider.mockResolvedValue(
        Response.json({
          ok: true,
          access_token: 'xoxb-installed',
          team: { id: 'T123' },
          bot_user_id: 'U123',
          scope: 'users:read,users:read.email',
        }),
      );
      const callback = await h.request(`/connect/slack/callback?code=code&state=${oauthState}`, {
        cookies: owner,
        origin: 'https://slack.com',
      });
      expect(callback.status).toBe(302);
      const credentials = await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, slack));
      expect(credentials.access_token).toBe('xoxb-installed');
      expect(credentials.accessToken).toBeUndefined();
      expect(credentials.token).toBeUndefined();
      const [row] = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.select().from(schema.connections).where(eq(schema.connections.id, slack)),
      );
      expect(row?.config).toMatchObject({ teamId: 'T123', botUserId: 'U123', app_id: 'A123' });
    });
    // Each webhook test needs its own installed connection and delivery history.
    async function installedSlack() {
      const connection = await h.t.db.tenant(h.workspaceId, (tx) =>
        createConnection(
          tx,
          {
            kind: 'slack',
            config: { teamId: 'T123', botUserId: 'U123', pacing: 0 },
            credentials: { signingSecret: 'slack-hook', access_token: 'xoxb-installed' },
          },
          slackApiConnector as never,
        ),
      );
      return connection.id;
    }
    it('ingests signed Slack activity once across retries and refuses another team', async () => {
      const slack = await installedSlack();
      provider.mockImplementation(async (url) => {
        const method = new URL(String(url)).pathname.split('/').at(-1);
        if (method === 'auth.test') return Response.json({ ok: true, team_id: 'T123' });
        if (method === 'users.info')
          return Response.json({ ok: true, user: { id: 'U_HUMAN', is_bot: false } });
        expect(method).toBe('conversations.info');
        return Response.json({
          ok: true,
          channel: {
            id: 'C123',
            name: 'general',
            is_channel: true,
            is_private: false,
            is_archived: false,
          },
        });
      });
      const payload = {
        type: 'event_callback',
        team_id: 'T123',
        event_id: 'Ev1',
        event_time: Math.floor(now / 1000),
        event: {
          type: 'message',
          channel: 'C123',
          user: 'U_HUMAN',
          ts: '1788998400.000001',
          text: 'do not store this text',
        },
      };
      const send = async (body: unknown) => {
        const raw = JSON.stringify(body);
        const timestamp = String(Math.floor(now / 1000));
        const signature = `v0=${createHmac('sha256', 'slack-hook').update(`v0:${timestamp}:${raw}`).digest('hex')}`;
        return h.request(`/webhooks/slack/${slack}`, {
          method: 'POST',
          token: null,
          body: raw,
          headers: { 'x-slack-signature': signature, 'x-slack-request-timestamp': timestamp },
        });
      };
      expect((await send(payload)).status).toBe(202);
      expect((await send(payload)).status).toBe(202);
      const rows = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx
          .select()
          .from(schema.activityEvents)
          .where(eq(schema.activityEvents.connectionId, slack)),
      );
      expect(rows).toHaveLength(1);
      expect(onNativeIngest).toHaveBeenCalledTimes(1);
      expect(onNativeIngest.mock.calls[0]?.[0]).toMatchObject({
        workspaceId: h.workspaceId,
        connectionId: slack,
        insertedActivityIds: [rows[0]?.id],
      });
      expect(JSON.stringify(rows)).not.toContain('do not store this text');
      expect((await send({ ...payload, team_id: 'TOTHER' })).status).toBe(401);
      expect((await send({ ...payload, team_id: undefined })).status).toBe(401);
      expect((await send({ ...payload, team_id: '' })).status).toBe(401);
      const [original] = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.select().from(schema.connections).where(eq(schema.connections.id, slack)),
      );
      if (!original) throw new Error('missing Slack connection');
      const unpinned = { ...original.config };
      delete unpinned.teamId;
      await h.t.db.tenant(h.workspaceId, (tx) =>
        tx
          .update(schema.connections)
          .set({ config: unpinned })
          .where(eq(schema.connections.id, slack)),
      );
      try {
        expect((await send({ ...payload, team_id: 'TOTHER' })).status).toBe(401);
      } finally {
        await h.t.db.tenant(h.workspaceId, (tx) =>
          tx
            .update(schema.connections)
            .set({ config: original.config })
            .where(eq(schema.connections.id, slack)),
        );
      }
      await h.t.db.tenant(h.workspaceId, (tx) =>
        tx
          .update(schema.connections)
          .set({ config: { ...original.config, channels: ['#excluded'] } })
          .where(eq(schema.connections.id, slack)),
      );
      try {
        expect(
          (
            await send({
              ...payload,
              event_id: 'EvExcluded',
              event: { ...payload.event, ts: '1788998400.000099' },
            })
          ).status,
        ).toBe(202);
        const scoped = await h.t.db.tenant(h.workspaceId, (tx) =>
          tx
            .select()
            .from(schema.activityEvents)
            .where(eq(schema.activityEvents.connectionId, slack)),
        );
        expect(scoped).toHaveLength(1);
      } finally {
        await h.t.db.tenant(h.workspaceId, (tx) =>
          tx
            .update(schema.connections)
            .set({ config: original.config })
            .where(eq(schema.connections.id, slack)),
        );
      }
      expect(onNativeIngest).toHaveBeenCalledTimes(1);
    });
    it('sanitizes provider transport errors and releases the app creation claim', async () => {
      const state = await githubState();
      provider.mockResolvedValue(Response.json({}));
      provider.mockImplementationOnce(async () => {
        throw new Error('private conversion code and credentials');
      });
      const response = await h.request(`/connect/github/manifest?code=sensitive&state=${state}`, {
        cookies: owner,
      });
      expect(response.status).toBe(502);
      expect(await response.text()).not.toContain('private conversion');
      expect(
        (await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, github))).app_setup_attempt,
      ).toBeUndefined();
      expect(await githubState()).toHaveLength(43);
    });
    it('serializes external app creation across independently minted states', async () => {
      const firstState = await githubState();
      const secondState = await githubState();
      let release: () => void = () => {};
      let started: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const ready = new Promise<void>((resolve) => {
        started = resolve;
      });
      provider.mockImplementation(async () => {
        started();
        await gate;
        return Response.json({
          id: 456,
          slug: 'replacement',
          client_id: 'client',
          client_secret: 'secret',
          webhook_secret: 'hook',
          pem: 'private',
        });
      });
      const first = h.request(`/connect/github/manifest?code=first&state=${firstState}`, {
        cookies: owner,
      });
      await ready;
      try {
        const second = await h.request(
          `/connect/github/manifest?code=second&state=${secondState}`,
          { cookies: owner },
        );
        expect(second.status).toBe(409);
        expect(provider).toHaveBeenCalledTimes(1);
        expect(
          (await h.request(`/connect/github/start?connection=${github}`, { cookies: owner }))
            .status,
        ).toBe(409);
      } finally {
        release();
      }
      expect((await first).status).toBe(302);
      const [row] = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.select().from(schema.connections).where(eq(schema.connections.id, github)),
      );
      expect(row?.config.installation_id).toBeUndefined();
    });
    it('does not clear a replacement configuration token written while Slack updates', async () => {
      await h.t.db.tenant(h.workspaceId, async (tx) => {
        const current = await readCredentials(tx, slack);
        await setCredentials(tx, slack, { ...current, configToken: 'old-config' });
      });
      const start = await h.request(`/connect/slack/start?connection=${slack}`, { cookies: owner });
      const state = /name="state" value="([^"]+)"/.exec(await start.text())?.[1] ?? '';
      provider.mockImplementation(async () => {
        await h.t.db.tenant(h.workspaceId, async (tx) => {
          const current = await readCredentials(tx, slack);
          await setCredentials(tx, slack, { ...current, configToken: 'replacement-config' });
        });
        return Response.json({ ok: true });
      });
      const response = await h.request('/connect/slack/manifest', {
        method: 'POST',
        cookies: owner,
        body: new URLSearchParams({ state }),
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
      });
      expect(response.status).toBe(409);
      const stored = await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, slack));
      expect(stored.configToken).toBe('replacement-config');
      expect(stored.app_setup_attempt).toBeUndefined();
    });
    it('reads the Slack token exchange once and bounded, however the body arrives', async () => {
      const bounded = await h.t.db.tenant(h.workspaceId, (tx) =>
        createConnection(
          tx,
          {
            kind: 'slack',
            config: { teamId: 'T_BOUND', pacing: 0 },
            credentials: { clientId: 'bound-client', clientSecret: 'bound-secret' },
          },
          slackApiConnector as never,
        ),
      );
      const begin = async () => {
        const start = await h.request(`/connect/slack/start?connection=${bounded.id}`, {
          cookies: owner,
        });
        return new URL(start.headers.get('location') ?? '').searchParams.get('state') ?? '';
      };
      // 20 MiB of valid JSON, 1 MiB at a time: only the bounded reader may see
      // it, and it must stop pulling past its limit rather than read it all.
      let pulled = 0;
      let cancelled = false;
      const head = new TextEncoder().encode(
        '{"ok":true,"access_token":"xoxb-huge","team":{"id":"T_BOUND"},"bot_user_id":"U_B","pad":"',
      );
      const chunk = new Uint8Array(1024 * 1024).fill(0x61);
      provider.mockResolvedValueOnce(
        new Response(
          new ReadableStream<Uint8Array>({
            pull(c) {
              if (pulled === 0) c.enqueue(head);
              else if (pulled >= 20) {
                c.enqueue(new TextEncoder().encode('"}'));
                c.close();
                return;
              } else c.enqueue(chunk);
              pulled += 1;
            },
            cancel() {
              cancelled = true;
            },
          }),
        ),
      );
      const huge = await h.request(`/connect/slack/callback?code=huge&state=${await begin()}`, {
        cookies: owner,
      });
      expect(huge.status).toBeGreaterThanOrEqual(400);
      expect(pulled).toBeLessThan(12);
      expect(cancelled).toBe(true);
      // One-byte fragments still make one token response.
      const json = JSON.stringify({
        ok: true,
        access_token: 'xoxb-fragmented',
        team: { id: 'T_BOUND' },
        bot_user_id: 'U_FRAG',
      });
      let offset = 0;
      provider.mockResolvedValueOnce(
        new Response(
          new ReadableStream<Uint8Array>({
            pull(c) {
              if (offset === json.length) c.close();
              else c.enqueue(Uint8Array.of(json.charCodeAt(offset++)));
            },
          }),
        ),
      );
      const fragmented = await h.request(
        `/connect/slack/callback?code=fragmented&state=${await begin()}`,
        { cookies: owner },
      );
      expect(fragmented.status).toBe(302);
      const [row] = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.select().from(schema.connections).where(eq(schema.connections.id, bounded.id)),
      );
      expect(row?.config).toMatchObject({ teamId: 'T_BOUND', botUserId: 'U_FRAG' });
      const stored = await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, bounded.id));
      expect(stored.access_token).toBe('xoxb-fragmented');
    });
    it('accepts rotating Slack bot tokens and refreshes only authenticated workspace data', async () => {
      const rotating = await h.t.db.tenant(h.workspaceId, (tx) =>
        createConnection(
          tx,
          {
            kind: 'slack',
            config: { teamId: 'T_ROTATE', pacing: 0 },
            credentials: {
              clientId: 'rotating-client',
              clientSecret: 'rotating-secret',
              signingSecret: 'rotating-hook',
            },
          },
          slackApiConnector as never,
        ),
      );
      const start = await h.request(`/connect/slack/start?connection=${rotating.id}`, {
        cookies: owner,
      });
      const state = new URL(start.headers.get('location') ?? '').searchParams.get('state');
      provider.mockResolvedValueOnce(
        Response.json({
          ok: true,
          access_token: 'xoxe.xoxb-initial',
          token_type: 'bot',
          expires_in: 43200,
          refresh_token: 'xoxe-refresh',
          team: { id: 'T_ROTATE' },
          bot_user_id: 'U_ROTATE',
        }),
      );
      expect(
        (
          await h.request(`/connect/slack/callback?code=rotating&state=${state}`, {
            cookies: owner,
          })
        ).status,
      ).toBe(302);
      await h.t.db.tenant(h.workspaceId, async (tx) => {
        const stored = await readCredentials(tx, rotating.id);
        expect(stored.access_token).toBe('xoxe.xoxb-initial');
        expect(stored.refresh_token).toBe('xoxe-refresh');
        await setCredentials(tx, rotating.id, { ...stored, expires_at: '2000-01-01T00:00:00Z' });
      });
      provider.mockClear();
      provider.mockImplementation(async (url, init) => {
        if (String(url).endsWith('/oauth.v2.access'))
          return Response.json({
            ok: true,
            token_type: 'bot',
            access_token: 'xoxe.xoxb-renewed',
            refresh_token: 'xoxe-next',
            expires_in: 43200,
          });
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer xoxe.xoxb-renewed');
        if (String(url).endsWith('/auth.test'))
          return Response.json({ ok: true, team_id: 'T_ROTATE' });
        if (String(url).endsWith('/users.info'))
          return Response.json({ ok: true, user: { id: 'U_HUMAN', is_bot: false } });
        expect(String(url)).toContain('/conversations.info');
        return Response.json({
          ok: true,
          channel: {
            id: 'C_ROTATE',
            name: 'general',
            is_channel: true,
            is_private: false,
            is_archived: false,
          },
        });
      });
      const payload = {
        type: 'event_callback',
        team_id: 'T_ROTATE',
        event: { type: 'message', channel: 'C_ROTATE', user: 'U_HUMAN', ts: '1788998400.000010' },
      };
      const send = (body: unknown, valid = true) => {
        const raw = JSON.stringify(body);
        const timestamp = String(Math.floor(now / 1000));
        return h.request(`/webhooks/slack/${rotating.id}`, {
          method: 'POST',
          token: null,
          body: raw,
          headers: {
            'x-slack-request-timestamp': timestamp,
            'x-slack-signature': valid
              ? `v0=${createHmac('sha256', 'rotating-hook').update(`v0:${timestamp}:${raw}`).digest('hex')}`
              : 'v0=bad',
          },
        });
      };
      expect((await send(payload, false)).status).toBe(401);
      expect((await send({ ...payload, team_id: 'T_OTHER' })).status).toBe(401);
      expect((await send({ type: 'url_verification', challenge: 'still-valid' })).status).toBe(200);
      expect(provider).not.toHaveBeenCalled();
      expect((await send(payload)).status).toBe(202);
      expect(
        provider.mock.calls.map(([url]) => new URL(String(url)).pathname.split('/').at(-1)),
      ).toEqual(['oauth.v2.access', 'conversations.info', 'auth.test', 'users.info']);
      const stored = await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, rotating.id));
      expect(stored.access_token).toBe('xoxe.xoxb-renewed');
      expect(stored.refresh_token).toBe('xoxe-next');
      const activities = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx
          .select()
          .from(schema.activityEvents)
          .where(eq(schema.activityEvents.connectionId, rotating.id)),
      );
      expect(activities).toHaveLength(1);
    });
    it('keeps committed source data if background processing is unavailable', async () => {
      const slack = await installedSlack();
      provider.mockImplementation(async (url) => {
        const method = new URL(String(url)).pathname.split('/').at(-1);
        if (method === 'auth.test') return Response.json({ ok: true, team_id: 'T123' });
        if (method === 'users.info')
          return Response.json({ ok: true, user: { id: 'U_HUMAN', is_bot: false } });
        expect(method).toBe('conversations.info');
        return Response.json({
          ok: true,
          channel: {
            id: 'C123',
            name: 'general',
            is_channel: true,
            is_private: false,
            is_archived: false,
          },
        });
      });
      onNativeIngest.mockRejectedValueOnce(new Error('queue credentials must not leak'));
      const raw = JSON.stringify({
        type: 'event_callback',
        team_id: 'T123',
        event_id: 'Ev2',
        event_time: Math.floor(now / 1000),
        event: { type: 'message', channel: 'C123', user: 'U_HUMAN', ts: '1788998400.000002' },
      });
      const timestamp = String(Math.floor(now / 1000));
      const signature = `v0=${createHmac('sha256', 'slack-hook').update(`v0:${timestamp}:${raw}`).digest('hex')}`;
      const response = await h.request(`/webhooks/slack/${slack}`, {
        method: 'POST',
        token: null,
        body: raw,
        headers: { 'x-slack-signature': signature, 'x-slack-request-timestamp': timestamp },
      });
      expect(response.status).toBe(202);
      expect(await response.text()).not.toContain('queue credentials');
      const rows = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx
          .select()
          .from(schema.activityEvents)
          .where(eq(schema.activityEvents.connectionId, slack)),
      );
      expect(onNativeIngest).toHaveBeenCalledTimes(1);
      expect(rows).toHaveLength(1);
    });
  },
);
