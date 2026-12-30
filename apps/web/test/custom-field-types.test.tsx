/**
 * The profile editor applies the API's type checks before Save, so an
 * invalid value such as "twelve" for an int field is explained and not sent.
 */
import { screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { MEMBER, recorded, reset, server } from './server.js';

beforeEach(reset);

it('refuses a word in a whole-number field before saving it', async () => {
  server.use(
    http.get('/v1/members/:id', () =>
      HttpResponse.json({
        ...MEMBER,
        customFields: [{ key: 'seats', name: 'Seats', valueType: 'int', value: '12' }],
      }),
    ),
  );
  const { user } = mountAt('/members/mem-1');
  await user.click(await screen.findByRole('button', { name: 'Edit Seats' }));
  const input = screen.getByLabelText('Edit Seats');
  await user.clear(input);
  await user.type(input, 'twelve');
  const row = screen.getByTestId('custom-field');
  expect(within(row).getByRole('alert')).toHaveTextContent(
    'Seats is a whole-number (int) field, so its value must be digits such as 12 — not "twelve".',
  );
  expect(input).toHaveAttribute('aria-invalid', 'true');
  expect(within(row).getByRole('button', { name: 'Save' })).toBeDisabled();
  await user.type(input, '{Enter}');
  expect(recorded.some((r) => r.path.endsWith('/custom-fields') && r.method === 'POST')).toBe(
    false,
  );
  await user.clear(input);
  await user.type(input, '14');
  expect(within(row).queryByRole('alert')).toBeNull();
  expect(within(row).getByRole('button', { name: 'Save' })).toBeEnabled();
});

it('preserves a multiline member field when appending text', async () => {
  server.use(
    http.get('/v1/members/:id', () =>
      HttpResponse.json({
        ...MEMBER,
        customFields: [{ key: 'plan', name: 'Plan', valueType: 'string', value: '  Dawn\r\nTeam' }],
      }),
    ),
  );
  const { user } = mountAt('/members/mem-1');
  await user.click(await screen.findByRole('button', { name: 'Edit Plan' }));
  await user.type(screen.getByLabelText('Edit Plan'), ' 3');
  await user.click(
    within(screen.getByTestId('custom-field')).getByRole('button', { name: 'Save' }),
  );
  await waitFor(() =>
    expect(
      recorded.find((r) => r.method === 'POST' && r.path.endsWith('/custom-fields'))?.body,
    ).toMatchObject({ value: '  Dawn\nTeam 3' }),
  );
});

it('drops stray spaces around a single line', async () => {
  server.use(
    http.get('/v1/members/:id', () =>
      HttpResponse.json({
        ...MEMBER,
        customFields: [{ key: 'plan', name: 'Plan', valueType: 'string', value: 'Dawn' }],
      }),
    ),
  );
  const { user } = mountAt('/members/mem-1');
  await user.click(await screen.findByRole('button', { name: 'Edit Plan' }));
  await user.type(screen.getByLabelText('Edit Plan'), ' Pro {Enter}');
  await waitFor(() =>
    expect(
      recorded.find((r) => r.method === 'POST' && r.path.endsWith('/custom-fields'))?.body,
    ).toMatchObject({ value: 'Dawn Pro' }),
  );
});
