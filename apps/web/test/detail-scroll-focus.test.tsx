import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { screen, waitFor } from '@testing-library/react';
import { expect, it } from 'vitest';
import { mountAt } from './render.js';

it('keeps account settings through Sign out in one scroll area below the header', async () => {
  const { user, reload } = mountAt('/account');
  const signOut = await screen.findByRole('button', { name: 'Sign out' });
  const scroller = signOut.closest('.page-scroll');
  expect(scroller).toHaveClass('min-h-0', 'overflow-y-auto');
  expect(scroller).toContainElement(screen.getByRole('heading', { name: 'Profile' }));
  expect(scroller).toContainElement(await screen.findByRole('button', { name: 'Add passkey' }));
  expect(scroller).toContainElement(screen.getByText('Backup codes'));
  expect(scroller).not.toContainElement(screen.getByRole('heading', { name: 'Account' }));
  expect(signOut).not.toHaveClass('md:hidden');
  await user.click(signOut);
  await waitFor(() => expect(reload).toHaveBeenCalledOnce());
});

it('reserves the sticky tabs and focus outline when scrolling member controls into view', async () => {
  // jsdom cannot scroll or lay out a sticky header. Apply the production
  // scroller rule and check the browser's focus-scroll clearance contract.
  const theme = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '../src/theme.css'),
    'utf8',
  );
  const style = document.createElement('style');
  style.textContent = theme.match(/\.page-scroll\s*\{[^}]*\}/)?.[0] ?? '';
  document.head.append(style);
  try {
    const { user } = mountAt('/members/mem-1');
    await user.click(await screen.findByRole('button', { name: 'Edit profile' }));
    const correct = await screen.findByRole('button', { name: 'Correct title' });
    const scroller = correct.closest('.page-scroll');
    expect(scroller).not.toBeNull();
    await user.click(screen.getByRole('button', { name: 'Add note' }));
    expect(scroller).toContainElement(await screen.findByRole('textbox', { name: 'Add a note' }));
    for (const split of screen.getAllByRole('button', { name: /^Split / })) {
      expect(scroller).toContainElement(split);
    }
    await waitFor(() => expect(screen.getByLabelText('Add a note')).toHaveFocus());
    correct.focus();
    await user.tab();
    await user.tab({ shift: true });
    expect(correct).toHaveFocus();
    // 42px opaque navigation plus 4px for the focus outline.
    expect(
      Number.parseFloat(getComputedStyle(scroller as Element).scrollPaddingTop),
    ).toBeGreaterThanOrEqual(46);
  } finally {
    style.remove();
  }
});
