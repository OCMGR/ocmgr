import { screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { describe, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { server, setAuth } from './server.js';

describe('Account · Profile', () => {
  it('says where a found photo came from, and turns it off with Use initials', async () => {
    setAuth({ image: '/auth/avatar/user-1?v=abc', imageSource: 'gravatar' });
    let asked = false;
    server.use(
      http.post('/auth/avatar/initials', () => {
        asked = true;
        setAuth({ image: null, imageSource: 'initials' });
        return HttpResponse.json({ image: null, imageSource: 'initials' });
      }),
    );
    const { user } = mountAt('/account');
    expect(await screen.findByText('From Gravatar, for ada@lattice.com.')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Use initials' }));
    expect(asked).toBe(true);
    expect(await screen.findByText('Initials, by your choice.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Find my photo' })).toBeVisible();
  });

  it('uploads a photo as the raw request body', async () => {
    setAuth({ image: null, imageSource: null });
    let sent: { userId: string | null; type: string | null; size: number } | null = null;
    server.use(
      http.post('/auth/avatar', async ({ request }) => {
        sent = {
          userId: request.headers.get('x-ocmgr-user'),
          type: request.headers.get('content-type'),
          size: (await request.arrayBuffer()).byteLength,
        };
        setAuth({ image: '/auth/avatar/user-1?v=def', imageSource: 'upload' });
        return HttpResponse.json({ image: '/auth/avatar/user-1?v=def', imageSource: 'upload' });
      }),
    );
    const { user } = mountAt('/account');
    expect(await screen.findByText('Showing your initial.')).toBeVisible();
    const picker = document.querySelector('input[type="file"]') as HTMLInputElement;
    await user.upload(picker, new File([new Uint8Array(32)], 'me.png', { type: 'image/png' }));
    await waitFor(() => expect(sent).toEqual({ userId: 'user-1', type: 'image/png', size: 32 }));
    expect(await screen.findByText('Uploaded by you.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Replace photo' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Remove' })).toBeVisible();
  });

  it('renames through Better Auth’s own update-user', async () => {
    let body: unknown = null;
    server.use(
      http.post('/auth/update-user', async ({ request }) => {
        body = { userId: request.headers.get('x-ocmgr-user'), payload: await request.json() };
        return HttpResponse.json({ status: true });
      }),
    );
    const { user } = mountAt('/account');
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    const field = screen.getByRole('textbox', { name: 'Name' });
    await user.clear(field);
    await user.type(field, 'Ada King{Enter}');
    await waitFor(() => expect(body).toEqual({ userId: 'user-1', payload: { name: 'Ada King' } }));
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Name' })).toBeNull());
  });
});
