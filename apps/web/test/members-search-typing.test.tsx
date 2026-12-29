import { fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { mountAt } from './render.js';
import { reset } from './server.js';

const table = vi.hoisted(() => ({ renders: 0 }));
vi.mock('../src/screens/members/table.js', async (original) => {
  const actual = await original<typeof import('../src/screens/members/table.js')>();
  return {
    ...actual,
    MembersTable: (props: Parameters<typeof actual.MembersTable>[0]) => {
      table.renders++;
      return actual.MembersTable(props);
    },
  };
});

beforeEach(reset);

it('does not redraw the member table for each key typed in the search', async () => {
  const { queryClient } = mountAt('/members');
  const input = await screen.findByRole('searchbox', { name: 'Search members' });
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  const before = table.renders;
  for (const value of ['p', 'pr', 'pri']) fireEvent.change(input, { target: { value } });
  expect(input).toHaveValue('pri');
  expect(screen.getByRole('button', { name: 'Save as segment' })).toBeVisible();
  expect(table.renders).toBe(before);
});
