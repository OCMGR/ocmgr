import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { localCallback } from '../src/api/two-factor.js';
import { mountAt } from './render.js';
import { server, setAuth } from './server.js';

vi.mock('qrcode', () => ({
  default: { toDataURL: vi.fn(async () => 'data:image/png;base64,fixture') },
}));
const codes = Array.from({ length: 10 }, (_, i) => `code${i}-backup`);
function factors(enabled = false) {
  const writes: { path: string; body: unknown }[] = [];
  server.use(
    http.get('/auth/two-factor/status', () =>
      HttpResponse.json({
        enabled,
        totpEnabled: enabled,
        passkeys: 0,
        passkeysAllowed: true,
        backupCodesRemaining: enabled ? 8 : 0,
      }),
    ),
    http.post('/auth/two-factor/enable', () =>
      HttpResponse.json({
        totpURI: 'otpauth://totp/Datum?secret=JBSWY3DPEHPK3PXP&issuer=Datum',
        backupCodes: codes,
      }),
    ),
    http.post('/auth/two-factor/:action', async ({ request, params }) => {
      writes.push({ path: String(params.action), body: await request.json() });
      if (params.action === 'verify-totp') enabled = true;
      return HttpResponse.json({ status: true, backupCodes: codes });
    }),
  );
  return writes;
}

describe('two-factor screens', () => {
  it('clears the displayed account when leaving required setup', async () => {
    factors();
    setAuth({ twoFactorRequired: true });
    const { user, queryClient, reload } = mountAt('/');
    await user.click(await screen.findByRole('button', { name: 'Start again' }));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(queryClient.getQueryData(['auth', 'context'])).toMatchObject({ signedIn: false });
    expect(queryClient.getQueryData(['auth', 'context'])).not.toHaveProperty('user');
  });

  it('Account renders local QR, verifies six digits and requires saving the ten backup codes', async () => {
    const writes = factors();
    const { user } = mountAt('/account');
    await user.click(await screen.findByRole('button', { name: 'Set up' }));
    const sheet = within(
      await screen.findByRole('dialog', { name: 'Set up an authenticator app' }),
    );
    expect(await sheet.findByRole('img')).toHaveAttribute('src', 'data:image/png;base64,fixture');
    expect(sheet.getByText('JBSW Y3DP EHPK 3PXP')).toBeVisible();
    fireEvent.change(sheet.getByLabelText('Digit 1'), { target: { value: '123456' } });
    await user.click(sheet.getByRole('button', { name: 'Verify' }));
    expect(await sheet.findByText(codes[0] as string)).toBeVisible();
    expect(sheet.getAllByRole('listitem')).toHaveLength(10);
    expect(sheet.getByRole('button', { name: 'Done' })).toBeDisabled();
    await user.click(sheet.getByRole('checkbox', { name: "I've saved my backup codes" }));
    await user.click(sheet.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(writes).toContainEqual({
      path: 'verify-totp',
      body: { code: '123456', trustDevice: false },
    });
    expect(screen.getByText('Passkeys', { selector: 'p' })).toBeVisible();
    expect(screen.queryByText('Trusted devices')).toBeNull();
  });

  it('challenge accepts a pasted code, allows recovery, and reports a refused code', async () => {
    setAuth({ signedIn: false });
    const writes: unknown[] = [];
    server.use(
      http.post('/auth/two-factor/verify-backup-code', async ({ request }) => {
        writes.push(await request.json());
        return HttpResponse.json(
          { message: 'Invalid backup code', code: 'INVALID_BACKUP_CODE' },
          { status: 401 },
        );
      }),
    );
    const { user } = mountAt('/two-factor');
    expect(await screen.findByRole('heading', { name: 'One more step' })).toBeVisible();
    expect(screen.getAllByRole('textbox')).toHaveLength(6);
    fireEvent.paste(screen.getByLabelText('Digit 1'), {
      clipboardData: { getData: () => '123 456' },
    });
    expect(screen.getByLabelText('Digit 6')).toHaveValue('6');
    await user.type(screen.getByLabelText('Digit 3'), '9');
    expect(screen.getByLabelText('Digit 3')).toHaveValue('9');
    expect(screen.getByLabelText('Digit 6')).toHaveValue('6');
    await user.click(screen.getByRole('button', { name: 'Use a backup code' }));
    await user.type(screen.getByLabelText('Backup code'), 'once-only');
    await user.click(screen.getByRole('button', { name: 'Verify →' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Invalid backup code');
    expect(writes).toEqual([{ code: 'once-only', trustDevice: false }]);
    expect(screen.queryByText('Use a passkey')).toBeNull();
  });

  it('offers a fresh email link when a secret operation needs recent sign-in', async () => {
    factors(true);
    server.use(
      http.post('/auth/two-factor/view-backup-codes', () =>
        HttpResponse.json(
          { code: 'FRESH_SESSION_REQUIRED', message: 'Sign in again to change two-factor' },
          { status: 403 },
        ),
      ),
    );
    const { user } = mountAt('/account');
    await user.click(await screen.findByRole('button', { name: 'View' }));
    await user.click(await screen.findByRole('button', { name: 'Send a fresh sign-in link' }));
    expect(await screen.findByRole('button', { name: 'Check your inbox' })).toBeDisabled();
  });

  it('asks an enrolled user to verify and returns the fresh sign-in to the original destination', async () => {
    setAuth({ twoFactorRequired: true, twoFactorEnabled: true });
    const writes = factors(true);
    const links: unknown[] = [];
    server.use(
      http.post('/auth/sign-in/magic-link', async ({ request }) => {
        links.push(await request.json());
        return HttpResponse.json({ status: true });
      }),
    );
    const path = '/two-factor/setup?callbackURL=%2Faccount';
    const previous = location.href;
    try {
      history.replaceState(null, '', path);
      const { user } = mountAt(path);
      await user.click(await screen.findByRole('button', { name: 'Send a fresh sign-in link' }));
      await waitFor(() =>
        expect(links).toEqual([expect.objectContaining({ callbackURL: '/account' })]),
      );
    } finally {
      history.replaceState(null, '', previous);
    }
    expect(writes).toEqual([]);
  });

  it('required setup stays on the code-saving step after enrollment', async () => {
    setAuth({ twoFactorRequired: true });
    factors();
    const { user, queryClient } = mountAt('/');
    expect(await screen.findByRole('heading', { name: 'Set up two-factor' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Set up an authenticator app' }));
    fireEvent.change(await screen.findByLabelText('Digit 1'), { target: { value: '123456' } });
    await user.click(screen.getByRole('button', { name: 'Verify and continue →' }));
    expect(await screen.findByRole('heading', { name: 'Save your codes' })).toBeVisible();
    setAuth({ twoFactorRequired: false, twoFactorEnabled: true });
    await queryClient.refetchQueries({ queryKey: ['auth', 'context'] });
    expect(screen.getByRole('heading', { name: 'Save your codes' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Continue to Datum →' })).toBeDisabled();
  });

  it('shows enrollment counts and sends the Require two-factor switch', async () => {
    const writes: unknown[] = [];
    server.use(
      http.get('/v1/workspace-users', () =>
        HttpResponse.json({
          callerId: 'user-1',
          invitations: [],
          users: [
            { userId: 'user-1', twoFactorEnabled: true, lastSignInMethod: 'two_factor' },
            { userId: 'user-2', twoFactorEnabled: false, lastSignInMethod: 'sso' },
          ],
        }),
      ),
      http.patch('/v1/settings', async ({ request }) => {
        writes.push(await request.json());
        return HttpResponse.json({ requireTwoFactor: true });
      }),
    );
    const { user } = mountAt('/settings?section=security');
    expect(
      await screen.findByText('1 of 2 members have set it up.', { exact: false }),
    ).toBeVisible();
    await user.click(
      await screen.findByRole('switch', {
        name: "Require two-factor for people who don't use SSO",
      }),
    );
    await waitFor(() => expect(writes).toEqual([{ requireTwoFactor: true }]));
  });

  it('shows a sign-in column and confirms an owner reset before sending it', async () => {
    const resets: unknown[] = [];
    server.use(
      http.get('/v1/workspace-users', () =>
        HttpResponse.json({
          callerId: 'user-1',
          invitations: [],
          users: [
            { userId: 'user-1', twoFactorEnabled: true, lastSignInMethod: 'sso' },
            { userId: 'user-2', twoFactorEnabled: true, lastSignInMethod: 'two_factor' },
          ],
        }),
      ),
      http.post('/auth/two-factor/reset', async ({ request }) => {
        resets.push(await request.json());
        return HttpResponse.json({ reset: true });
      }),
    );
    const { user } = mountAt('/settings?section=members');
    expect(await screen.findByRole('columnheader', { name: 'Sign-in' })).toBeVisible();
    expect(await screen.findByText('Two-factor', { exact: true })).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Actions for grace@lattice.com' }));
    await user.click(screen.getByRole('menuitem', { name: 'Reset two-factor' }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    expect(resets).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Actions for grace@lattice.com' }));
    await user.click(screen.getByRole('menuitem', { name: 'Reset two-factor' }));
    const dialog = await screen.findByRole('dialog', { name: "Reset Grace Hopper's two-factor?" });
    expect(resets).toEqual([]);
    await user.click(within(dialog).getByRole('button', { name: 'Reset two-factor' }));
    await waitFor(() => expect(resets).toEqual([{ userId: 'user-2' }]));
  });

  it('rejects foreign return destinations', () => {
    expect(localCallback('https://evil.test/')).toBe('/');
    expect(localCallback('//evil.test/')).toBe('/');
    expect(localCallback('http://ocmgr.test//evil.test/')).toBe('/');
    expect(localCallback(null, '//evil.test/')).toBe('/');
    expect(localCallback('https://evil.test/', '/account')).toBe('/account');
    expect(localCallback('/consent?client_id=example')).toBe('/consent?client_id=example');
  });
});
