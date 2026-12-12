/**
 * Moving from one member's page to another's starts the second page afresh.
 *
 * Both use `/members/$id`, so route identity alone does not reset dialogs
 * or typed values. ⌘K can navigate while a dialog is open; the new member
 * must not inherit the first member's unfinished tag, merge or split.
 */
import { screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { recorded, reset } from './server.js';

beforeEach(reset);

it('closes a dialog opened on one member when the page moves to another', async () => {
  const { user, router } = mountAt('/members/mem-1');
  await user.click(await screen.findByRole('button', { name: '+ tag' }));
  await user.type(screen.getByPlaceholderText('champion'), 'speaker');
  expect(screen.getByRole('dialog', { name: 'Add a tag' })).toBeVisible();

  await router.navigate({ to: '/members/$id', params: { id: 'mem-2' } });
  await waitFor(() => expect(recorded.some((r) => r.path === '/v1/members/mem-2')).toBe(true));
  expect(screen.queryByRole('dialog', { name: 'Add a tag' })).toBeNull();
});
