/**
 * Settings → Agents & privacy (ADR 0047): the privacy mode, the gateways and
 * their data access policy, the preview, the disclosure log and the purpose
 * of an API key.
 */
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import { fieldGroups, fieldLabel } from '../src/lib/gateway-fields.js';
import { ACTION_MAPPINGS, previewVerdict } from '../src/screens/settings/gateway-sheet.js';
import { mountAt } from './render.js';
import { bodyOf, recorded, reset, SETTINGS, server, setAuth } from './server.js';

beforeEach(reset);

const POLICY = {
  fields: ['email', 'custom.plan'],
  embed: false,
  max_members_per_call: 50,
  act_only: false,
  require_plan_over: 10,
};

const gateway = (patch: Record<string, unknown> = {}) => ({
  id: '11111111-1111-4111-8111-111111111111',
  slug: 'swag',
  display_name: 'Swag store',
  url: 'https://swag.example/mcp',
  kind: 'mcp',
  connection_id: null,
  mapping: null,
  auth_mode: 'oauth2',
  status: 'connected',
  connected: true,
  policy: POLICY,
  gateway_url: 'https://app.ocmgr.com/mcp/ws-1/gateway/swag',
  created_at: '2026-11-01T00:00:00Z',
  updated_at: '2026-11-01T00:00:00Z',
  deleted_at: null,
  ...patch,
});

type Mode = 'standard' | 'masked' | 'pseudonymous';
const patches: { agent_privacy?: Mode }[] = [];
beforeEach(() => {
  patches.length = 0;
});

function withPrivacy(mode: Mode) {
  const settings = { ...SETTINGS, agent_privacy: mode };
  server.use(
    http.get('/v1/settings', () => HttpResponse.json(settings)),
    http.patch('/v1/settings', async ({ request }) => {
      const body = (await request.json()) as { agent_privacy?: Mode };
      patches.push(body);
      if (body.agent_privacy) settings.agent_privacy = body.agent_privacy;
      return HttpResponse.json(settings);
    }),
  );
}

function withGateways(servers: unknown[]) {
  server.use(
    http.get('/v1/gateway-servers', () => HttpResponse.json({ servers, nextCursor: null })),
    http.get('/v1/resolutions', () => HttpResponse.json({ resolutions: [], nextCursor: null })),
  );
}

describe('privacy mode', () => {
  it('switches to a stricter mode at once and asks before loosening', async () => {
    withPrivacy('masked');
    withGateways([]);
    const { user } = mountAt('/settings?section=agents');
    const mode = await screen.findByRole('group', { name: 'Privacy mode' });
    await waitFor(() => expect(within(mode).getByRole('radio', { name: /Masked/ })).toBeChecked());

    await user.click(within(mode).getByRole('radio', { name: /Pseudonymous/ }));
    await waitFor(() =>
      expect(within(mode).getByRole('radio', { name: /Pseudonymous/ })).toBeChecked(),
    );
    expect(patches).toEqual([{ agent_privacy: 'pseudonymous' }]);

    await user.click(within(mode).getByRole('radio', { name: /Standard/ }));
    expect(await screen.findByText('Switch agents to Standard mode?')).toBeVisible();
    expect(patches).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Switch mode' }));
    await waitFor(() => expect(patches).toHaveLength(2));
    expect(patches[1]).toEqual({ agent_privacy: 'standard' });
  });

  it('is read-only for a member, who sees no gateways', async () => {
    setAuth({ role: 'member' });
    withPrivacy('pseudonymous');
    withGateways([gateway()]);
    mountAt('/settings?section=agents');
    const mode = await screen.findByRole('group', { name: 'Privacy mode' });
    expect(mode).toBeDisabled();
    expect(await screen.findByText(/Only an owner can see or change gateways/)).toBeVisible();
    expect(screen.queryByText('Swag store')).toBeNull();
    expect(recorded.some((r) => r.path === '/v1/gateway-servers')).toBe(false);
  });
});

describe('gateways', () => {
  it('opens a new gateway on its Data access tab, with no unsaved-changes prompt', async () => {
    withPrivacy('pseudonymous');
    const servers: unknown[] = [];
    server.use(
      http.get('/v1/gateway-servers', () => HttpResponse.json({ servers, nextCursor: null })),
      http.get('/v1/resolutions', () => HttpResponse.json({ resolutions: [], nextCursor: null })),
      http.post('/v1/gateway-servers', async ({ request }) => {
        const body = (await request.json()) as { display_name: string; slug: string };
        const created = gateway({
          display_name: body.display_name,
          slug: body.slug,
          status: 'pending',
          connected: false,
          auth_mode: 'none',
          policy: { ...POLICY, fields: [] },
        });
        servers.push(created);
        return HttpResponse.json(created);
      }),
    );
    const { user } = mountAt('/settings?section=agents&gateway=new');
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Display name'), 'Swag store');
    await user.type(within(dialog).getByLabelText('Upstream URL'), 'https://swag.example/mcp');
    await user.click(within(dialog).getByRole('button', { name: 'Add gateway' }));
    expect(await screen.findByRole('button', { name: 'Data access' })).toBeVisible();
    expect(screen.queryByText('Unsaved changes')).toBeNull();
  });

  it('lists each gateway with its fields as two chips then a count', async () => {
    withPrivacy('pseudonymous');
    withGateways([
      gateway({ policy: { ...POLICY, fields: ['email', 'name', 'company', 'title'] } }),
      gateway({
        id: '22222222-2222-4222-8222-222222222222',
        slug: 'linear',
        display_name: 'Linear',
        status: 'needs_auth',
        connected: false,
        policy: { ...POLICY, fields: [] },
      }),
    ]);
    mountAt('/settings?section=agents');
    expect(await screen.findByText('Swag store')).toBeVisible();
    expect(screen.getByText('Email')).toBeVisible();
    expect(screen.getByText('Name')).toBeVisible();
    expect(screen.getByText('+2')).toBeVisible();
    expect(screen.getByText('Needs sign-in')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Connect' })).toBeVisible();
  });

  it('shows an empty state with the one primary action', async () => {
    withPrivacy('pseudonymous');
    withGateways([]);
    mountAt('/settings?section=agents');
    expect(await screen.findByText(/No gateways yet/)).toBeVisible();
    expect(screen.getAllByRole('button', { name: /Add gateway/ }).length).toBeGreaterThan(0);
  });

  it('saves the data access policy with the fields, tools and limits chosen', async () => {
    withPrivacy('pseudonymous');
    withGateways([gateway()]);
    const puts: unknown[] = [];
    server.use(
      http.put('/v1/gateway-servers/:id/policy', async ({ request }) => {
        const body = (await request.json()) as { policy: typeof POLICY };
        puts.push(body);
        return HttpResponse.json(gateway({ policy: body.policy }));
      }),
    );
    const { user } = mountAt('/settings?section=agents');
    await user.click(await screen.findByRole('button', { name: 'Open Swag store' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/1 of 9/)).toBeVisible();

    await user.click(within(dialog).getByRole('checkbox', { name: /^Company/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Only these' }));
    await user.type(within(dialog).getByLabelText('Add tool'), 'create_order{Enter}');
    const perCall = within(dialog).getByLabelText('Members per call');
    await user.clear(perCall);
    await user.type(perCall, '20');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).toEqual({
      policy: {
        ...POLICY,
        fields: ['email', 'custom.plan', 'company'],
        tools: ['create_order'],
        max_members_per_call: 20,
      },
    });
  });

  it('previews a call and says whether it would go through, never values', async () => {
    withPrivacy('pseudonymous');
    withGateways([gateway({ policy: { ...POLICY, tools: ['create_order'] } })]);
    const bodies: unknown[] = [];
    server.use(
      http.post('/v1/gateway-servers/:id/preview', async ({ request }) => {
        bodies.push(await request.json());
        return HttpResponse.json({
          references: [
            {
              path: '$.to',
              memberRef: '{{datum:0b7e}}',
              memberLabel: 'Member 0b7e',
              field: 'email',
              allowed: true,
              available: true,
              reason: null,
            },
            {
              path: '$.phone',
              memberRef: '{{datum:0b7e}}',
              memberLabel: 'Member 0b7e',
              field: 'phone',
              allowed: false,
              available: true,
              reason: 'field not allowed',
            },
          ],
          would_call: false,
          distinct_members: 1,
          reason: null,
        });
      }),
    );
    const { user } = mountAt('/settings?section=agents');
    await user.click(await screen.findByRole('button', { name: 'Open Swag store' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Preview' }));
    const args = within(dialog).getByLabelText('Example arguments');
    await user.click(args);
    await user.paste('{"to":"{{datum:0b7e.email}}"}');
    await user.click(within(dialog).getByRole('button', { name: 'Run preview' }));
    expect(await within(dialog).findByText('Would be refused: 1 not allowed.')).toBeVisible();
    expect(bodies[0]).toEqual({ tool: 'create_order', arguments: { to: '{{datum:0b7e.email}}' } });
  });
});

describe('gateway sheet tabs', () => {
  it('keeps unsaved settings when you switch tabs, and asks before closing', async () => {
    withPrivacy('pseudonymous');
    withGateways([gateway()]);
    const { user } = mountAt('/settings?section=agents');
    await user.click(await screen.findByRole('button', { name: 'Open Swag store' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Settings' }));
    const name = within(dialog).getByLabelText('Display name');
    await user.clear(name);
    await user.type(name, 'Swag shop');
    await user.click(within(dialog).getByRole('button', { name: 'Data access' }));
    await user.click(within(dialog).getByRole('button', { name: 'Settings' }));
    expect(within(dialog).getByLabelText('Display name')).toHaveValue('Swag shop');
    await user.click(within(dialog).getByRole('button', { name: 'Close dialog' }));
    expect(await screen.findAllByText('Unsaved changes')).toHaveLength(1);
  });
});

describe('disclosures', () => {
  it('names the gateway, the fields and the member count for each call', async () => {
    withPrivacy('pseudonymous');
    const swag = gateway();
    server.use(
      http.get('/v1/gateway-servers', () =>
        HttpResponse.json({ servers: [swag], nextCursor: null }),
      ),
      http.get('/v1/resolutions', () =>
        HttpResponse.json({
          resolutions: [
            {
              id: '33333333-3333-4333-8333-333333333333',
              ephemeral: [],
              members: [
                { memberId: '44444444-4444-4444-8444-444444444444', fields: ['email'] },
                { memberId: '55555555-5555-4555-8555-555555555555', fields: ['email'] },
              ],
              server: swag.id,
              tool: 'create_order',
              actor: { type: 'api', id: 'key-1' },
              surface: 'act',
              time: new Date().toISOString(),
            },
          ],
          nextCursor: null,
        }),
      ),
    );
    mountAt('/settings?section=agents&privacy_view=disclosures');
    expect(await screen.findByText('create_order')).toBeVisible();
    expect(screen.getAllByText((_, el) => el?.textContent === '2 members').length).toBeGreaterThan(
      0,
    );
    expect(screen.getByText(/zapier push · act/)).toBeVisible();
  });

  it('labels a one-time reference apart from the member it was sent with', async () => {
    withPrivacy('pseudonymous');
    const swag = gateway();
    server.use(
      http.get('/v1/gateway-servers', () =>
        HttpResponse.json({ servers: [swag], nextCursor: null }),
      ),
      http.get('/v1/resolutions', () =>
        HttpResponse.json({
          resolutions: [
            {
              id: '66666666-6666-4666-8666-666666666666',
              ephemeral: [{ token: 'sHuKQ-q2I3dGbpapaGrWPVsQP4AEscVs', kind: 'email' }],
              members: [{ memberId: '44444444-4444-4444-8444-444444444444', fields: ['name'] }],
              server: swag.id,
              tool: 'create_order',
              actor: { type: 'api', id: 'key-1' },
              surface: 'mcp_gateway',
              time: new Date().toISOString(),
            },
          ],
          nextCursor: null,
        }),
      ),
    );
    mountAt('/settings?section=agents&privacy_view=disclosures');
    expect(await screen.findByText('create_order')).toBeVisible();
    expect(screen.getAllByText('Unknown email').length).toBeGreaterThan(0);
    expect(
      screen.getAllByText((_, el) => el?.textContent === '1 member · 1 unknown').length,
    ).toBeGreaterThan(0);
  });
});

describe('API key purpose', () => {
  it('defaults a new key to Agent outside standard, and says which mode it follows', async () => {
    withPrivacy('pseudonymous');
    const { user } = mountAt('/settings?section=access');
    await user.click(await screen.findByRole('button', { name: 'Create API key' }));
    await waitFor(() => expect(screen.getByLabelText('Used by')).toHaveValue('agent'));
    expect(screen.getByText(/Agent keys follow the privacy mode, now/)).toBeVisible();
    await user.type(screen.getByLabelText('What is it for'), 'claude');
    await user.click(screen.getByRole('button', { name: 'Create key' }));
    await waitFor(() =>
      expect(
        bodyOf(recorded.find((r) => r.method === 'POST' && r.path === '/v1/api-keys')),
      ).toMatchObject({ name: 'claude', purpose: 'agent' }),
    );
  });
});

describe('the field vocabulary', () => {
  it('keeps a saved field whose source has gone, so saving never drops it', () => {
    const groups = fieldGroups(['github'], [], ['handle.discourse', 'custom.gone']);
    const accounts = groups.find((g) => g.id === 'accounts')?.options.map((o) => o.field);
    const custom = groups.find((g) => g.id === 'custom')?.options.map((o) => o.field);
    expect(accounts).toContain('handle.discourse');
    expect(custom).toContain('custom.gone');
    expect(fieldLabel('handle.github')).toBe('GitHub handle');
  });

  it('offers exactly the reviewed action mappings in the catalogue', () => {
    const dir = join(
      dirname(fileURLToPath(import.meta.url)),
      '../../../packages/connectors/catalogue/actions',
    );
    const ids = readdirSync(dir)
      .filter((f) => f.endsWith('.yaml'))
      .map((f) => f.replace(/\.yaml$/, ''))
      .sort();
    expect(ACTION_MAPPINGS.map((m) => m.id).sort()).toEqual(ids);
  });

  it('words the preview verdict', () => {
    expect(
      previewVerdict({ references: [], would_call: true, distinct_members: 0, reason: null }),
    ).toBe('Would go through. No references to resolve.');
  });
});
