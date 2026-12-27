import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('browser workspace preconditions', () => {
  let h: ApiHarness;
  let owner: string[];
  let second: string;

  beforeAll(async () => {
    h = await apiHarness({ auth: true });
    if (!h.workspace || !h.signIn) throw new Error('Expected an authenticated harness');
    second = await h.workspace('Second workspace');
    owner = await h.signIn('owner@precondition.example');
    await h.signIn('owner@precondition.example', { workspaceId: second });
  });
  afterAll(async () => h.close());

  it('keeps session and tenant JSON out of response caches', async () => {
    for (const path of [
      '/auth/context',
      '/auth/get-session',
      '/auth/oauth/connectors',
      '/v1/settings',
    ]) {
      const response = await h.request(path, { cookies: owner });
      expect(response.status, path).toBe(200);
      expect(response.headers.get('cache-control'), path).toContain('no-store');
    }
    const signedOut = await h.request('/auth/context', { token: null });
    expect(signedOut.headers.get('cache-control')).toBe('private, no-store');
    const apiKey = await h.request('/v1/settings', { token: h.readToken });
    expect(apiKey.headers.get('cache-control')).toBe('private, no-store');
  });

  it('requires the same signed-in person even when both accounts belong to the workspace', async () => {
    if (!h.signIn) throw new Error('Expected an authenticated harness');
    const first = await h.signIn('first@shared.example');
    const next = await h.signIn('second@shared.example');
    const prior = await h.json<{ user: { id: string } }>('/auth/context', { cookies: first });
    const headers = { 'x-ocmgr-workspace': h.workspaceId, 'x-ocmgr-user': prior.user.id };
    expect((await h.request('/v1/settings', { cookies: first, headers })).status).toBe(200);
    for (const [path, method] of [
      ['/v1/settings', 'PATCH'],
      ['/auth/oauth/connectors', 'GET'],
      ['/auth/oauth/connectors/revoke', 'POST'],
      ['/auth/organization/invite-member', 'POST'],
      ['/auth/avatar', 'POST'],
      ['/auth/two-factor/reset', 'POST'],
      ['/auth/passkey/list-user-passkeys', 'GET'],
      ['/auth/passkey/delete-passkey', 'POST'],
      ['/auth/two-factor/status', 'GET'],
      ['/auth/two-factor/generate-backup-codes', 'POST'],
      ['/auth/sign-out', 'POST'],
    ] as const) {
      const response = await h.request(path, { cookies: next, method, headers });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        error: { details: { reason: 'user_changed' } },
      });
    }
    const path = `/v1/export?download=1&expected_user=${prior.user.id}`;
    expect(await h.json('/auth/context', { cookies: next })).toMatchObject({ signedIn: true });
    expect(await h.json('/auth/context', { cookies: next, headers })).toMatchObject({
      signedIn: true,
    });
    expect((await h.request(path, { cookies: next })).status).toBe(409);
    const start = `/connect/slack/start?connection=one&expected_user=${prior.user.id}`;
    expect((await h.request(start, { cookies: next })).status).toBe(409);
    expect((await h.request(path, { cookies: first })).status).toBe(200);
    const avatar = `/v1/members/11111111-1111-4111-8111-111111111111/avatar?expected_workspace=${h.workspaceId}&expected_user=${prior.user.id}`;
    expect((await h.request(avatar, { cookies: next })).status).toBe(409);
    expect((await h.request(avatar, { cookies: first })).status).toBe(404);
  });

  it('checks every download precondition and compares workspace IDs case-insensitively', async () => {
    const { activeWorkspaceId, user } = await h.json<{
      activeWorkspaceId: string;
      user: { id: string };
    }>('/auth/context', { cookies: owner });
    const path = `/v1/export?format=json&expected_workspace=${activeWorkspaceId}&expected_user=${user.id}`;
    for (const [key, reason] of [
      ['expected_workspace', 'workspace_changed'],
      ['expected_user', 'user_changed'],
    ]) {
      const response = await h.request(`${path}&${key}=stale`, { cookies: owner });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { details: { reason } } });
    }
    const avatar = '/v1/members/11111111-1111-4111-8111-111111111111/avatar';
    const query = `expected_workspace=${activeWorkspaceId}&expected_workspace=${activeWorkspaceId.toUpperCase()}`;
    expect((await h.request(`${avatar}?${query}`, { cookies: owner })).status).toBe(404);
    const keyed = await h.request(`${avatar}?${query}&expected_user=a&expected_user=b`, {
      token: h.readToken,
    });
    expect(keyed.status).toBe(404);
    const conflicting = await h.request(`${avatar}?identity=a&identity=b`, { token: h.readToken });
    expect(conflicting.status).toBe(400);
    expect(await conflicting.json()).toMatchObject({
      error: { code: 'USAGE', message: expect.stringContaining('Conflicting values for identity') },
    });
  });

  it('refuses a stale settings draft after another tab switches the shared session', async () => {
    const saved = await h.request('/v1/settings', {
      cookies: owner,
      method: 'PATCH',
      headers: { 'x-ocmgr-workspace': h.workspaceId.toUpperCase() },
      body: JSON.stringify({ reply_sla_hours: 36 }),
    });
    expect(saved.status, await saved.clone().text()).toBe(200);
    const switched = await h.request('/auth/organization/set-active', {
      cookies: owner,
      method: 'POST',
      body: JSON.stringify({ organizationId: second }),
    });
    expect(switched.status, await switched.clone().text()).toBe(200);
    const stale = await h.request('/v1/settings', {
      cookies: owner,
      method: 'PATCH',
      headers: { 'x-ocmgr-workspace': h.workspaceId },
      body: JSON.stringify({ reply_sla_hours: 72 }),
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({
      error: { code: 'CONFLICT', details: { reason: 'workspace_changed' } },
    });
    const current = await h.json<{ replySlaHours: number }>('/v1/settings', {
      cookies: owner,
      headers: { 'x-ocmgr-workspace': second },
    });
    expect(current.replySlaHours).not.toBe(72);
    const first = await h.json<{ replySlaHours: number }>('/v1/settings', {
      token: h.adminToken,
      headers: { 'x-ocmgr-workspace': second },
    });
    expect(first.replySlaHours).toBe(36);
    const context = await h.json<{ activeWorkspaceId: string }>('/auth/context', {
      cookies: owner,
      headers: { 'x-ocmgr-workspace': h.workspaceId },
    });
    expect(context.activeWorkspaceId).toBe(second);
  });

  it('also guards active-workspace connector reads and revocations', async () => {
    for (const [path, method] of [
      ['/auth/oauth/connectors', 'GET'],
      ['/auth/oauth/connectors/revoke', 'POST'],
    ] as const) {
      const response = await h.request(path, {
        cookies: owner,
        method,
        headers: { 'x-ocmgr-workspace': 'not-this-workspace' },
      });
      expect(response.status).toBe(409);
    }
  });

  it('refuses stale CSV download URLs without replacing streamed downloads with fetch', async () => {
    for (const path of ['/v1/export', '/v1/export/organisations', '/v1/export/activity']) {
      const response = await h.request(
        `${path}?format=csv&download=1&expected_workspace=${h.workspaceId}`,
        { cookies: owner },
      );
      expect(response.status).toBe(409);
    }
    const current = await h.request(
      `/v1/export?format=csv&download=1&expected_workspace=${second}`,
      { cookies: owner },
    );
    expect(current.status, await current.clone().text()).toBe(200);
    expect(current.headers.get('content-disposition')).toContain('attachment');
    // Supplying a current header must not hide a stale URL precondition.
    const conflicting = await h.request(`/v1/export?expected_workspace=${h.workspaceId}`, {
      cookies: owner,
      headers: { 'x-ocmgr-workspace': second },
    });
    expect(conflicting.status).toBe(409);
  });
});
