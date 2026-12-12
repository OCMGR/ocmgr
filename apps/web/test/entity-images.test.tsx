import { fireEvent, render } from '@testing-library/react';
import { expect, it } from 'vitest';
import { Avatar } from '../src/ui/primitives.js';

it('renders a lazy member thumbnail, falls back on failure, and recovers for another account', () => {
  const view = render(<Avatar name="Ada" memberId="member-a" hasAvatar />);
  const image = view.container.querySelector('img');
  if (!image) throw new Error('missing image');
  expect(image).toHaveAttribute('loading', 'lazy');
  expect(new URL(image.src).pathname).toBe('/v1/members/member-a/avatar');
  fireEvent.error(image);
  expect(view.container.textContent).toBe('A');
  view.rerender(<Avatar name="Bea" memberId="member-b" hasAvatar />);
  expect(view.container.querySelector('img')).not.toBeNull();
});
it('renders a lazy organisation logo or the initial when absent', () => {
  const view = render(<Avatar name="Acme" organisationId="org-a" hasLogo />);
  const image = view.container.querySelector('img');
  if (!image) throw new Error('missing image');
  expect(new URL(image.src).pathname).toBe('/v1/organisations/org-a/logo');
  expect(image).toHaveAttribute('loading', 'lazy');
  view.rerender(<Avatar name="Acme" organisationId="org-a" hasLogo={false} />);
  expect(view.container.querySelector('img')).toBeNull();
  expect(view.container.textContent).toBe('A');
});
