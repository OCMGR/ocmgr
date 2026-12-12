import { act, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import { maskWebhookUrl, webhookUrlCarriesSecret } from '../src/screens/SourceWebhook.js';
import { mountAt } from './render.js';
import { server, setAuth } from './server.js';
import { CONNECTOR_FIXTURES } from './source-fixtures.js';

beforeEach(() => {
  server.use(http.get('/v1/events', () => HttpResponse.json({ events: [], total: 0, limit: 5 })));
});

describe('source webhook URLs', () => {
  it('prepares only on owner action and copies the provider URL verbatim', async () => {
    let calls = 0;
    server.use(
      http.post('/v1/connections/:id/webhook', async ({ request }) => {
        if (!((await request.json()) as { dryRun?: boolean }).dryRun) calls++;
        return HttpResponse.json({
          url: 'https://hooks.community.test/e/slack-generated',
          transport: 'hookdeck',
          status: 'ready',
          hint: 'Register this URL with Slack.',
        });
      }),
    );
    const { user } = mountAt('/sources/c1');
    const get = await screen.findByRole('button', { name: 'Get URL' });
    expect(calls).toBe(0);
    await user.click(get);
    await user.click(screen.getByRole('button', { name: 'Prepare webhook' }));
    expect(await screen.findByLabelText('Webhook URL for Slack')).toHaveValue(
      'https://hooks.community.test/e/slack-generated',
    );
    await user.click(screen.getByRole('button', { name: 'Copy webhook URL for Slack' }));
    expect(
      await screen.findByRole('button', { name: 'Copied webhook URL for Slack' }),
    ).toBeVisible();
    expect(calls).toBe(1);
  });
  it('discards an initial preview that predates a completed preparation', async () => {
    let release = () => {};
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    let prepared = false;
    let previews = 0;
    server.use(
      http.post('/v1/connections/:id/webhook', async ({ request }) => {
        const { dryRun } = (await request.json()) as { dryRun?: boolean };
        if (!dryRun) prepared = true;
        const transport = prepared ? 'hookdeck' : 'direct';
        if (dryRun && ++previews === 1) await waiting;
        return HttpResponse.json({
          url: 'https://hooks.example.test/source',
          transport,
          status: dryRun ? 'preview' : 'ready',
          hint: 'Gateway prepared.',
        });
      }),
    );
    const { user, queryClient } = mountAt('/sources/c1?tab=settings');
    await waitFor(() => expect(previews).toBe(1));
    try {
      await user.click(screen.getByRole('button', { name: 'Webhook URL' }));
      await user.click(await screen.findByRole('button', { name: 'Prepare webhook' }));
      await waitFor(() => expect(previews).toBeGreaterThan(1));
    } finally {
      release();
    }
    expect(await screen.findByRole('button', { name: 'Rotate gateway credential' })).toBeEnabled();
    expect(queryClient.getQueryData(['webhook-preview', 'c1'])).toMatchObject({
      transport: 'hookdeck',
    });
  });
  it('offers rotation from a dry run alone, confirms it and gives a retry path without showing a credential', async () => {
    const requests: unknown[] = [];
    let rotations = 0;
    server.use(
      http.post('/v1/connections/:id/webhook', async ({ request }) => {
        const body = (await request.json()) as {
          dryRun?: boolean;
          rotateDeliveryToken?: boolean;
        };
        requests.push(body);
        const base = {
          url: 'https://hooks.example.test/test/rotation-secret-fixture',
          transport: 'hookdeck',
          urlContainsSecret: true,
        };
        if (body.dryRun)
          return HttpResponse.json({
            ...base,
            status: 'preview',
            hint: 'Would change nothing.',
            ...(rotations === 1 ? { deliveryTokenRotation: 'pending' } : {}),
          });
        rotations += 1;
        return HttpResponse.json(
          rotations === 1
            ? {
                ...base,
                status: 'unavailable',
                deliveryTokenRotation: 'pending',
                hint: 'Rotation incomplete; retry preparation.',
              }
            : {
                ...base,
                status: 'ready',
                deliveryTokenRotation: 'complete',
                hint: 'Gateway credential rotated.',
              },
        );
      }),
    );
    const { user, queryClient } = mountAt('/sources/c1?tab=settings');
    await user.click(await screen.findByRole('button', { name: 'Rotate gateway credential' }));
    // This action must not require Prepare, which would re-provision the route.
    expect(requests).toEqual([{ dryRun: true }]);
    const dialog = await screen.findByRole('dialog', {
      name: 'Rotate this gateway delivery credential?',
    });
    expect(
      within(dialog).getByText(
        /provider webhook URL, OAuth access and receiver secret stay the same/,
      ),
    ).toBeVisible();
    await user.click(within(dialog).getByRole('button', { name: 'Rotate credential' }));
    expect(await screen.findByText('Rotation incomplete; retry preparation.')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Finish credential rotation' }));
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Finish rotation' }),
    );
    expect(await screen.findByText('Gateway credential rotated.')).toBeVisible();
    expect(requests.filter((body) => !(body as { dryRun?: boolean }).dryRun)).toEqual([
      { rotateDeliveryToken: true },
      { finishPendingRotationOnly: true },
    ]);
    expect(document.body.textContent).not.toContain('api_key');
    expect(queryClient.getMutationCache().getAll()).toHaveLength(0);
    expect(JSON.stringify(queryClient.getQueryData(['webhook-preview', 'c1']))).not.toContain(
      'rotation-secret-fixture',
    );
  });
  it('reconciles a pending rotation after recovery and preserves a finish confirmation already open', async () => {
    let pending = true;
    const writes: unknown[] = [];
    server.use(
      http.post('/v1/connections/:id/webhook', async ({ request }) => {
        const body = (await request.json()) as { dryRun?: boolean };
        if (!body.dryRun) writes.push(body);
        return HttpResponse.json({
          url: 'https://hooks.example.test/source',
          transport: 'hookdeck',
          ...(pending ? { deliveryTokenRotation: 'pending' } : {}),
          status: body.dryRun ? 'preview' : 'unavailable',
          hint: pending ? 'Rotation in progress.' : 'No gateway credential rotation is pending.',
        });
      }),
    );
    const { user, queryClient } = mountAt('/sources/c1?tab=settings');
    await user.click(await screen.findByRole('button', { name: 'Finish credential rotation' }));
    pending = false;
    await act(() => queryClient.invalidateQueries({ queryKey: ['webhook-preview', 'c1'] }));
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Finish rotation' }),
    );
    await waitFor(() => expect(writes).toEqual([{ finishPendingRotationOnly: true }]));
    expect(await screen.findByRole('button', { name: 'Rotate gateway credential' })).toBeVisible();
  });
  it.each(['confirmation', 'completed'] as const)(
    'keeps a rotation %s on the source where it began',
    async (phase) => {
      const rotations: string[] = [];
      server.use(
        http.post('/v1/connections/:id/webhook', async ({ params, request }) => {
          const { dryRun } = (await request.json()) as { dryRun?: boolean };
          if (!dryRun) rotations.push(String(params.id));
          return HttpResponse.json({
            url: `https://hooks.example.test/${params.id}`,
            transport: 'hookdeck',
            status: dryRun ? 'preview' : 'ready',
            hint: dryRun ? 'Would change nothing.' : 'Rotation completed on first source.',
          });
        }),
      );
      const { user, router } = mountAt('/sources/c1?tab=settings');
      await user.click(await screen.findByRole('button', { name: 'Rotate gateway credential' }));
      const dialog = await screen.findByRole('dialog', {
        name: 'Rotate this gateway delivery credential?',
      });
      if (phase === 'completed') {
        await user.click(within(dialog).getByRole('button', { name: 'Rotate credential' }));
        await screen.findByText('Rotation completed on first source.');
      }
      await act(() =>
        router.navigate({ to: '/sources/$id', params: { id: 'c2' }, search: { tab: 'settings' } }),
      );
      await waitFor(() => expect(router.state.location.pathname).toBe('/sources/c2'));
      expect(
        screen.queryByRole('dialog', { name: 'Rotate this gateway delivery credential?' }),
      ).toBeNull();
      expect(screen.queryByText('Rotation completed on first source.')).toBeNull();
      expect(screen.queryByLabelText('Webhook URL for GitHub')).toBeNull();
      expect(rotations).toEqual(phase === 'completed' ? ['c1'] : []);
    },
  );
  it('shows a pending rotation on opening Settings, without a URL or a write', async () => {
    const requests: unknown[] = [];
    server.use(
      http.post('/v1/connections/:id/webhook', async ({ request }) => {
        requests.push(await request.json());
        return HttpResponse.json({
          url: 'https://ocmgr.example/webhooks/piece/c1/s3cr3t-from-the-vault',
          transport: 'hookdeck',
          status: 'preview',
          deliveryTokenRotation: 'pending',
          hint: 'Rotation is incomplete; retry preparation.',
          urlContainsSecret: true,
        });
      }),
    );
    mountAt('/sources/c1?tab=settings');
    expect(await screen.findByRole('button', { name: 'Finish credential rotation' })).toBeVisible();
    expect(screen.getByText('Rotation is incomplete; retry preparation.')).toBeVisible();
    expect(requests).toEqual([{ dryRun: true }]);
    expect(document.body.textContent).not.toContain('s3cr3t-from-the-vault');
  });
  it('offers no rotation for a source without a gateway', async () => {
    server.use(
      http.post('/v1/connections/:id/webhook', () =>
        HttpResponse.json({
          url: 'https://ocmgr.example/webhooks/slack/c1',
          transport: 'direct',
          status: 'preview',
          hint: 'Would prepare a Hookdeck source.',
        }),
      ),
    );
    mountAt('/sources/c1?tab=settings');
    expect(await screen.findByRole('button', { name: 'Webhook URL' })).toBeVisible();
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Rotate gateway credential' })).toBeNull(),
    );
  });
  it('shows the cached gateway URL with its management warning', async () => {
    server.use(
      http.post('/v1/connections/:id/webhook', () =>
        HttpResponse.json({
          url: 'https://hooks.community.test/kept',
          transport: 'hookdeck',
          status: 'unavailable',
          hint: 'Gateway management is unavailable. Keep the existing URL.',
        }),
      ),
    );
    const { user } = mountAt('/sources/c1');
    await user.click(await screen.findByRole('button', { name: 'Get URL' }));
    await user.click(screen.getByRole('button', { name: 'Prepare webhook' }));
    expect(await screen.findByText('Webhook gateway needs attention')).toBeVisible();
    expect(await screen.findByText(/Keep the existing URL/)).toBeVisible();
    expect(screen.getByLabelText('Webhook URL for Slack')).toHaveValue(
      'https://hooks.community.test/kept',
    );
  });
  it('does not offer gateway setup to workspace members', async () => {
    setAuth({ role: 'member' });
    const { user } = mountAt('/sources/c1');
    await screen.findByRole('heading', { name: 'Slack', level: 1 });
    expect(screen.queryByRole('button', { name: 'Get URL' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Actions for Slack' })).toBeNull();
    await user.click(
      within(screen.getByRole('navigation', { name: 'Source sections' })).getByRole('link', {
        name: 'Settings',
      }),
    );
    expect(screen.queryByRole('button', { name: 'Webhook URL' })).toBeNull();
  });

  it.each([
    {
      name: 'HubSpot',
      kind: 'piece:hubspot',
      transport: 'direct',
      url: 'https://ocmgr.example/webhooks/piece/c1/s3cr3t-from-the-vault',
      masked: 'https://ocmgr.example/webhooks/piece/c1/••••••••••••',
    },
    {
      name: 'Circle',
      kind: 'circle',
      transport: 'hookdeck',
      url: 'https://hooks.community.test/e/circle-source/s3cr3t-from-the-vault',
      masked: 'https://hooks.community.test/e/circle-source/••••••••••••',
    },
    ...['piece:hubspot', 'piece:typeform', 'piece:calendly', 'generic'].map((kind) => ({
      name: 'Gateway source',
      kind,
      transport: 'hookdeck',
      url: 'https://hooks.community.test/e/source/s3cr3t-from-the-vault',
      masked: 'https://hooks.community.test/e/source/••••••••••••',
    })),
  ])(
    'protects $name secret URLs, including custom gateway domains',
    async ({ name, kind, transport, url, masked }) => {
      server.use(
        http.get('/v1/connections/:id/discover', () =>
          HttpResponse.json({
            connectionId: 'c1',
            kind,
            connector: kind,
            targets: [],
            details: { forms: [], hasMore: false },
          }),
        ),
        http.get('/v1/connectors', () =>
          HttpResponse.json({
            connectors: [
              ...CONNECTOR_FIXTURES.filter((fixture) => fixture.kind !== kind),
              {
                kind,
                idScope: 'instance',
                name,
                category: 'community',
                direction: 'source',
                authKind: 'secret',
                webhook: true,
                description: 'Members, events and attendance.',
                credential: 'token',
                scheduledWalk: 'reconciliation',
              },
            ],
          }),
        ),
        http.post('/v1/connections/:id/webhook', () =>
          HttpResponse.json({
            url,
            transport,
            status: 'ready',
            hint: 'Treat this URL as private.',
            urlContainsSecret: true,
          }),
        ),
        http.get('/v1/connections', () =>
          HttpResponse.json({
            connections: [
              {
                id: 'c1',
                kind,
                connector: kind,
                name,
                status: 'active',
                hasCredentials: true,
                createdAt: new Date().toISOString(),
                identityCount: 3,
              },
            ],
          }),
        ),
      );
      const { user, queryClient } = mountAt('/sources/c1');
      await user.click(await screen.findByRole('button', { name: 'Get URL' }));
      await user.click(screen.getByRole('button', { name: 'Prepare webhook' }));
      const field = await screen.findByLabelText(`Webhook URL for ${name}`);
      expect(screen.getByText('Webhook ready')).toBeVisible();
      expect(screen.queryByText(/gateway needs attention/)).toBeNull();

      // The secret is not in the document, and the panel says why.
      expect(field).toHaveValue(masked);
      expect(field).not.toHaveValue(url);
      expect(queryClient.getMutationCache().getAll()).toHaveLength(0);
      expect(JSON.stringify(queryClient.getQueryData(['webhook-preview', 'c1']))).not.toContain(
        url,
      );
      expect(document.body.textContent).not.toContain('s3cr3t-from-the-vault');
      await user.hover(screen.getByText('Secret URL'));
      expect(await screen.findByText(/Treat this URL as a credential/)).toBeVisible();

      // Copying does not need it on screen — the clipboard is the point of asking.
      await user.click(screen.getByRole('button', { name: `Copy webhook URL for ${name}` }));
      expect(await navigator.clipboard.readText()).toBe(url);
      expect(document.body.textContent).not.toContain('s3cr3t-from-the-vault');

      await user.click(screen.getByRole('button', { name: `Reveal webhook URL for ${name}` }));
      expect(screen.getByLabelText(`Webhook URL for ${name}`)).toHaveValue(url);

      // And leaving with it on screen is a navigation that loses something.
      await user.click(screen.getByRole('link', { name: /Home/ }));
      const guard = await screen.findByRole('dialog', { name: 'A credential is on screen' });
      await user.click(within(guard).getByRole('button', { name: 'Stay here' }));
      expect(screen.getByLabelText(`Webhook URL for ${name}`)).toHaveValue(url);

      await user.click(screen.getByRole('button', { name: `Hide webhook URL for ${name}` }));
      expect(field).toHaveValue(masked);
      expect(document.body.textContent).not.toContain('s3cr3t-from-the-vault');
    },
  );

  it('leaves a signed provider endpoint alone: it is an address, not a key', () => {
    expect(webhookUrlCarriesSecret('https://ocmgr.example/webhooks/github/c2')).toBe(false);
    expect(webhookUrlCarriesSecret('https://hooks.community.test/e/slack-generated')).toBe(false);
    expect(webhookUrlCarriesSecret('https://ocmgr.example/webhooks/generic/c3/abc')).toBe(true);
    expect(maskWebhookUrl('https://ocmgr.example/webhooks/generic/c3/abc')).toBe(
      'https://ocmgr.example/webhooks/generic/c3/••••••••••••',
    );
  });
});
