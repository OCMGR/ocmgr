import { screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountAt } from './render.js';
import { reset, setAuth } from './server.js';

beforeEach(reset);
afterEach(() => vi.unstubAllGlobals());

describe.each([false, true])('send permissions (phone: %s)', (phone) => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: phone && query === '(max-width: 767px)',
      media: query,
      addEventListener() {},
      removeEventListener() {},
    }));
  });

  it.each(['member', 'viewer'] as const)('does not offer member sends to a %s', async (role) => {
    setAuth({ role });
    const { user } = mountAt('/members/mem-1');
    const actions = await screen.findByRole('button', { name: 'Member actions' });
    expect(screen.queryByRole('button', { name: 'Send to…' })).toBeNull();
    await user.click(actions);
    const menu = screen.getByRole('menu');
    expect(within(menu).queryByRole('menuitemradio', { name: 'Send to…' })).toBeNull();
    // The write role keeps ordinary edits, even though sends need admin scope.
    if (role === 'member')
      expect(within(menu).getByRole('menuitemradio', { name: 'Add tag' })).toBeVisible();
  });

  it.each(['member', 'viewer'] as const)(
    'does not offer organization sends to a %s',
    async (role) => {
      setAuth({ role });
      mountAt('/organisations/domain:lattice.com');
      await screen.findByRole('heading', { name: 'Lattice', level: 2 });
      expect(screen.queryByRole('button', { name: 'Send to…' })).toBeNull();
      if (role === 'member') expect(screen.getByRole('button', { name: 'Add note' })).toBeVisible();
    },
  );
});
