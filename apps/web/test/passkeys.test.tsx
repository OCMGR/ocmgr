import { screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountAt } from './render.js';
import { server, setAuth } from './server.js';

const key = {
  id: 'device',
  name: 'My phone',
  createdAt: '2026-11-01T00:00:00Z',
  lastUsedAt: null,
  deviceType: 'multiDevice',
  backedUp: true,
};
const registrationOptions = {
  challenge: 'Y2hhbGxlbmdl',
  rp: { id: 'ocmgr.test', name: 'Datum' },
  user: { id: 'dXNlcg', name: 'person', displayName: 'Person' },
  pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
  authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
};
const authenticationOptions = {
  challenge: 'Y2hhbGxlbmdl',
  rpId: 'ocmgr.test',
  userVerification: 'required',
  allowCredentials: [{ type: 'public-key', id: 'ZGV2aWNl' }],
};
const bytes = () => new Uint8Array([1, 2, 3]).buffer;
const credential = () => ({
  id: 'ZGV2aWNl',
  rawId: bytes(),
  type: 'public-key',
  authenticatorAttachment: 'platform',
  getClientExtensionResults: () => ({ credProps: { rk: true } }),
  response: {
    attestationObject: bytes(),
    clientDataJSON: bytes(),
    authenticatorData: bytes(),
    signature: bytes(),
    userHandle: bytes(),
    getTransports: () => ['internal'],
  },
});
const create = vi.fn();
const get = vi.fn();
beforeEach(() => {
  vi.stubGlobal('PublicKeyCredential', class {});
  Object.defineProperty(navigator, 'credentials', { configurable: true, value: { create, get } });
  create.mockResolvedValue(credential());
  get.mockResolvedValue(credential());
});
afterEach(() => {
  vi.unstubAllGlobals();
  create.mockReset();
  get.mockReset();
});
function status(allowed = true, passkeys = 1) {
  server.use(
    http.get('/auth/two-factor/status', () =>
      HttpResponse.json({
        enabled: passkeys > 0,
        totpEnabled: false,
        passkeys,
        passkeysAllowed: allowed,
        backupCodesRemaining: 10,
      }),
    ),
  );
}

describe('browser passkeys', () => {
  it('adds a passkey through navigator.credentials and requires saving the first backup codes', async () => {
    status(true, 0);
    const codes = Array.from({ length: 10 }, (_, i) => `backup-${i}`);
    const writes: unknown[] = [];
    server.use(
      http.get('/auth/passkey/generate-register-options', () =>
        HttpResponse.json(registrationOptions),
      ),
      http.post('/auth/passkey/verify-registration', async ({ request }) => {
        writes.push(await request.json());
        return HttpResponse.json({ passkey: key, backupCodes: codes });
      }),
    );
    const { user } = mountAt('/account');
    await user.click(await screen.findByRole('button', { name: 'Add passkey' }));
    const panel = within(await screen.findByRole('dialog', { name: 'Save your backup codes' }));
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        publicKey: expect.objectContaining({
          authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
        }),
      }),
    );
    expect(writes).toEqual([
      expect.objectContaining({ response: expect.objectContaining({ id: 'ZGV2aWNl' }) }),
    ]);
    expect(panel.getByRole('button', { name: 'Done' })).toBeDisabled();
    await user.click(panel.getByRole('checkbox', { name: "I've saved my backup codes" }));
    await user.click(panel.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
  it('lists safe device metadata, renames, and confirms removal', async () => {
    status();
    const writes: unknown[] = [];
    server.use(
      http.get('/auth/passkey/list-user-passkeys', () => HttpResponse.json([key])),
      http.post('/auth/passkey/update-passkey', async ({ request }) => {
        writes.push(await request.json());
        return HttpResponse.json({ passkey: key });
      }),
      http.post('/auth/passkey/delete-passkey', async ({ request }) => {
        writes.push(await request.json());
        return HttpResponse.json({ status: true });
      }),
    );
    const { user } = mountAt('/account');
    expect(await screen.findByText('My phone')).toBeVisible();
    expect(screen.getByText(/Never used · Synced/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Set up' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Rename' }));
    await user.clear(screen.getByLabelText('Name'));
    await user.type(screen.getByLabelText('Name'), 'Work phone');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(writes).toContainEqual({ id: 'device', name: 'Work phone' }));
    await user.click(screen.getByRole('button', { name: 'Remove' }));
    expect(writes).toHaveLength(1);
    const dialog = within(await screen.findByRole('dialog', { name: 'Remove My phone?' }));
    await user.click(dialog.getByRole('button', { name: 'Remove passkey' }));
    await waitFor(() => expect(writes).toContainEqual({ id: 'device' }));
  });
  it('hides management under Require SSO and explains an unavailable authenticator', async () => {
    status(false);
    const first = mountAt('/account');
    expect(await screen.findByText('Authenticator app')).toBeVisible();
    await waitFor(() => expect(screen.queryByText('Loading…')).toBeNull());
    expect(screen.queryByText('Passkeys')).toBeNull();
    first.unmount();
    status(true);
    vi.stubGlobal('PublicKeyCredential', undefined);
    mountAt('/account');
    expect(await screen.findByRole('button', { name: 'Add passkey' })).toBeDisabled();
    expect(screen.getByText(/This browser cannot use passkeys/)).toBeVisible();
  });
  it('reports freshness errors through the existing sign-in-again flow', async () => {
    status();
    server.use(
      http.get('/auth/passkey/generate-register-options', () =>
        HttpResponse.json(
          { code: 'FRESH_SESSION_REQUIRED', message: 'Sign in again to change two-factor' },
          { status: 403 },
        ),
      ),
    );
    const { user } = mountAt('/account');
    await user.click(await screen.findByRole('button', { name: 'Add passkey' }));
    expect(await screen.findByRole('button', { name: 'Send a fresh sign-in link' })).toBeVisible();
    expect(create).not.toHaveBeenCalled();
  });
  it('uses the challenge user options and trust choice, with the specified failure copy', async () => {
    setAuth({ signedIn: false });
    status();
    const writes: unknown[] = [];
    server.use(
      http.post('/auth/two-factor/passkey/options', () => HttpResponse.json(authenticationOptions)),
      http.post('/auth/two-factor/passkey/verify', async ({ request }) => {
        writes.push(await request.json());
        return HttpResponse.json({ code: 'PASSKEY_FAILED' }, { status: 400 });
      }),
    );
    const { user } = mountAt('/two-factor');
    await user.click(
      await screen.findByRole('checkbox', { name: 'Trust this device for 30 days' }),
    );
    const passkey = await screen.findByRole('button', { name: 'Use a passkey' });
    expect(screen.queryByText('Authenticator code')).toBeNull();
    expect(screen.getByLabelText('Backup code')).toBeVisible();
    await user.click(passkey);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      "That passkey didn't work. Try again or use a code.",
    );
    expect(get).toHaveBeenCalled();
    expect(writes).toEqual([expect.objectContaining({ trustDevice: true })]);
  });
  it('offers discoverable cell sign-in and username webauthn autocomplete', async () => {
    setAuth({ signedIn: false });
    server.use(
      http.get('/auth/passkey/generate-authenticate-options', () =>
        HttpResponse.json(authenticationOptions),
      ),
      http.post('/auth/passkey/verify-authentication', () =>
        HttpResponse.json({ code: 'PASSKEY_FAILED' }, { status: 400 }),
      ),
    );
    const { user } = mountAt('/');
    expect(await screen.findByLabelText('Work email')).toHaveAttribute(
      'autocomplete',
      'username webauthn',
    );
    await user.click(screen.getByRole('button', { name: 'Sign in with a passkey' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("That passkey didn't work");
    expect(get).toHaveBeenCalled();
  });
  it('renders the Passkey chip and includes passkey enrollment in the Security count', async () => {
    server.use(
      http.get('/v1/workspace-users', () =>
        HttpResponse.json({
          callerId: 'user-1',
          invitations: [],
          users: [
            { userId: 'user-1', passkeys: 1, twoFactorEnabled: true, lastSignInMethod: 'passkey' },
            {
              userId: 'user-2',
              passkeys: 0,
              twoFactorEnabled: false,
              lastSignInMethod: 'email_link',
            },
          ],
        }),
      ),
    );
    const first = mountAt('/settings?section=members');
    expect(await screen.findByText('Passkey', { exact: true })).toBeVisible();
    first.unmount();
    mountAt('/settings?section=security');
    expect(
      await screen.findByText('1 of 2 members have set it up.', { exact: false }),
    ).toBeVisible();
  });
});
