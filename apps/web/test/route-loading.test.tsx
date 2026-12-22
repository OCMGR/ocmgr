import { act, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { mountAt } from './render.js';

const chunk = vi.hoisted(() => {
  let release = () => {};
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { ready, release: () => release() };
});
vi.mock('../src/screens/Tags.js', async (original) => {
  await chunk.ready;
  return original();
});

it('removes revealed addresses and says it is loading while the next screen downloads', async () => {
  const { user, router } = mountAt('/members/mem-1');
  await user.click(await screen.findByRole('button', { name: 'Show addresses' }));
  await screen.findByText('priya.raghunathan@lattice.com');
  act(() => {
    void router.navigate({ to: '/tags' });
  });
  expect(await screen.findByText('Loading…')).toBeVisible();
  expect(screen.queryByText('priya.raghunathan@lattice.com')).not.toBeInTheDocument();
  act(() => chunk.release());
  expect(await screen.findByRole('heading', { name: 'Tags' })).toBeVisible();
  expect(screen.queryByText('Loading…')).not.toBeInTheDocument();
});
