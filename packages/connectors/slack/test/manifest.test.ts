import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import {
  createSlackManifestApp,
  renderSlackManifest,
  SLACK_BASE_MANIFEST,
  SLACK_MANIFEST_HASH,
  updateSlackManifestApp,
} from '../src/manifest.js';

describe('Slack manifest creation', () => {
  it('uses the shipped YAML and enables only the implemented events', () => {
    expect(SLACK_BASE_MANIFEST).toEqual(
      parse(
        readFileSync(new URL('../../../../deploy/slack-manifest.yaml', import.meta.url), 'utf8'),
      ),
    );
    const manifest = renderSlackManifest('https://ocmgr.test', 'connection');
    expect(manifest.settings.event_subscriptions?.request_url).toBe(
      'https://ocmgr.test/webhooks/slack/connection',
    );
    expect(manifest.oauth_config.redirect_urls).toEqual([
      'https://ocmgr.test/connect/slack/callback',
    ]);
    expect(manifest.settings.interactivity.is_enabled).toBe(false);
  });
  it('commits the signing secret before enabling event subscriptions', async () => {
    let committed = false;
    const methods: string[] = [];
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      methods.push(String(url));
      const body = init?.body as URLSearchParams;
      const manifest = JSON.parse(body.get('manifest') ?? '{}');
      if (String(url).endsWith('/apps.manifest.create')) {
        expect(manifest.settings.event_subscriptions).toBeUndefined();
        return Response.json({
          ok: true,
          app_id: 'A123',
          credentials: {
            client_id: 'client',
            client_secret: 'secret',
            signing_secret: 'signing',
            verification_token: 'verification',
          },
        });
      }
      expect(committed).toBe(true);
      expect(manifest.settings.event_subscriptions).toBeDefined();
      return Response.json({ ok: true });
    });
    const result = await createSlackManifestApp({
      configToken: 'config',
      publicUrl: 'https://ocmgr.test',
      connectionId: 'connection',
      fetch: fetcher,
      persist: async (app) => {
        expect(app.credentials).toEqual({
          clientId: 'client',
          clientSecret: 'secret',
          signingSecret: 'signing',
          verification_token: 'verification',
        });
        expect(app.credentials.configToken).toBeUndefined();
        committed = true;
      },
    });
    expect(methods).toHaveLength(2);
    expect(result.manifestHash).toBe(SLACK_MANIFEST_HASH);
  });
  it('never enables subscriptions when vault persistence fails', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        ok: true,
        app_id: 'A123',
        credentials: {
          client_id: 'c',
          client_secret: 's',
          signing_secret: 'sign',
          verification_token: 'v',
        },
      }),
    );
    await expect(
      createSlackManifestApp({
        configToken: 'config',
        publicUrl: 'https://ocmgr.test',
        connectionId: 'c',
        fetch: fetcher,
        persist: async () => {
          throw new Error('vault unavailable');
        },
      }),
    ).rejects.toThrow('vault unavailable');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('sanitizes unreadable provider bodies', async () => {
    await expect(
      updateSlackManifestApp({
        configToken: 'secret',
        appId: 'A123',
        publicUrl: 'https://ocmgr.test',
        connectionId: 'c',
        fetch: async () => new Response('private-credential-prefix'),
      }),
    ).rejects.toThrow('Slack returned unreadable manifest data');
  });
  it('updates the existing app and refuses provider errors without exposing credentials', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json({ ok: false, error: 'invalid_auth', private: 'never show' }),
      );
    await expect(
      updateSlackManifestApp({
        configToken: 'config',
        appId: 'A123',
        publicUrl: 'https://ocmgr.test',
        connectionId: 'c',
        fetch: fetcher,
      }),
    ).rejects.toThrow('Slack refused');
    expect((fetcher.mock.calls[0]?.[1]?.body as URLSearchParams | undefined)?.get('app_id')).toBe(
      'A123',
    );
  });
});
