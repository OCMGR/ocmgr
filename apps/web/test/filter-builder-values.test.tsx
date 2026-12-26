import { parseSegmentFilter, SEGMENT_FIELDS } from '@ocmgr/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { expect, it, vi } from 'vitest';
import { toBuilderRoot, toFilter } from '../src/lib/segment-filter.js';
import { FilterBuilder } from '../src/screens/FilterBuilder.js';

it.each([
  ['June 1, 2026', '2026-06-01'],
  ['2026-02-01T00:15:00+01:00', '2026-01-31'],
])('shows the UTC day of the saved cutoff %s without rewriting it', (value, expected) => {
  const client = new QueryClient();
  const changed = vi.fn();
  const filter = parseSegmentFilter({ field: 'contact.last_seen', op: 'after', value });
  render(
    <QueryClientProvider client={client}>
      <FilterBuilder root={toBuilderRoot(filter)} fields={SEGMENT_FIELDS} onChange={changed} />
    </QueryClientProvider>,
  );
  expect(screen.getByLabelText('Value for Last seen')).toHaveValue(expected);
  expect(changed).not.toHaveBeenCalled();
  client.clear();
});

it.each([
  ['after', 'before', '2026-02-01T00:15:00.123456+01:00', '2026-02-01T00:15:00.123456+01:00'],
  ['within_last', 'within_next', { days: 7 }, { days: 7 }],
  ['after', 'within_next', '2026-01-01', { days: 30 }],
  ['after', 'is_empty', '2026-01-01', undefined],
])('changes Last seen from %s to %s with the right value', (op, next, value, expected) => {
  const client = new QueryClient();
  const changed = vi.fn();
  const field = 'contact.last_seen';
  const filter = parseSegmentFilter({ field, op, value });
  render(
    <QueryClientProvider client={client}>
      <FilterBuilder root={toBuilderRoot(filter)} fields={SEGMENT_FIELDS} onChange={changed} />
    </QueryClientProvider>,
  );
  fireEvent.change(screen.getByLabelText('Operator for Last seen'), { target: { value: next } });
  const result = toFilter(changed.mock.calls[0]?.[0]);
  expect(result).toStrictEqual({
    all: [{ field, op: next, ...(expected === undefined ? {} : { value: expected }) }],
  });
  expect(parseSegmentFilter(result)).toEqual(result);
  client.clear();
});

it('takes a new number of days typed after the old one is cleared', async () => {
  const client = new QueryClient();
  const user = userEvent.setup();
  const filter = parseSegmentFilter({
    field: 'contact.last_seen',
    op: 'within_last',
    value: { days: 30 },
  });
  let latest: unknown;
  function Screen() {
    const [root, setRoot] = useState(toBuilderRoot(filter));
    latest = toFilter(root);
    return <FilterBuilder root={root} fields={SEGMENT_FIELDS} onChange={setRoot} />;
  }
  render(
    <QueryClientProvider client={client}>
      <Screen />
    </QueryClientProvider>,
  );
  const days = screen.getByLabelText('Value for Last seen');
  await user.clear(days);
  await user.type(days, '45');
  expect(days).toHaveValue(45);
  expect(latest).toEqual({
    all: [{ field: 'contact.last_seen', op: 'within_last', value: { days: 45 } }],
  });
  // An emptied box says what the filter still holds once it is left.
  await user.clear(days);
  await user.tab();
  expect(days).toHaveValue(45);
  client.clear();
});

it.each(['1.5', '3651'])('keeps %s out of a day window', (value) => {
  const client = new QueryClient();
  const changed = vi.fn();
  const filter = parseSegmentFilter({
    field: 'contact.last_seen',
    op: 'within_last',
    value: { days: 30 },
  });
  render(
    <QueryClientProvider client={client}>
      <FilterBuilder root={toBuilderRoot(filter)} fields={SEGMENT_FIELDS} onChange={changed} />
    </QueryClientProvider>,
  );
  const input = screen.getByLabelText('Value for Last seen');
  fireEvent.change(input, { target: { value } });
  expect(changed).not.toHaveBeenCalled();
  fireEvent.blur(input);
  expect(input).toHaveValue(30);
  fireEvent.change(input, { target: { value: '3650' } });
  expect(changed).toHaveBeenCalledOnce();
  client.clear();
});

it('keeps negative decimals for ordinary numeric comparisons', () => {
  const client = new QueryClient();
  const changed = vi.fn();
  const filter = parseSegmentFilter({ field: 'contact.identity_count', op: 'gt', value: 1 });
  render(
    <QueryClientProvider client={client}>
      <FilterBuilder root={toBuilderRoot(filter)} fields={SEGMENT_FIELDS} onChange={changed} />
    </QueryClientProvider>,
  );
  fireEvent.change(screen.getByLabelText('Value for Accounts'), { target: { value: '-1.5' } });
  expect(toFilter(changed.mock.calls[0]?.[0])).toEqual({
    all: [{ field: 'contact.identity_count', op: 'gt', value: -1.5 }],
  });
  client.clear();
});

it('uses the same day bounds for activity counts and lets the window be cleared', () => {
  const client = new QueryClient();
  const changed = vi.fn();
  const filter = parseSegmentFilter({
    field: 'activity.count',
    op: 'gte',
    value: 1,
    where: { source: 'github', within_last_days: 30 },
  });
  render(
    <QueryClientProvider client={client}>
      <FilterBuilder root={toBuilderRoot(filter)} fields={SEGMENT_FIELDS} onChange={changed} />
    </QueryClientProvider>,
  );
  // Before any connections are available the saved source is the fallback option.
  expect(screen.getByLabelText('Activity source')).toHaveValue('github');
  expect(screen.getByLabelText('Activity source')).toHaveDisplayValue('GitHub');
  const input = screen.getByLabelText('Activity window in days');
  for (const value of ['1.5', '3651', '0']) {
    fireEvent.change(input, { target: { value } });
    expect(changed).not.toHaveBeenCalled();
    fireEvent.blur(input);
    expect(input).toHaveValue(30);
  }
  fireEvent.change(input, { target: { value: '3650' } });
  expect(toFilter(changed.mock.calls[0]?.[0])).toMatchObject({
    all: [{ where: { within_last_days: 3650 } }],
  });
  fireEvent.change(input, { target: { value: '' } });
  expect(toFilter(changed.mock.calls[1]?.[0])).toMatchObject({
    all: [{ where: { source: 'github' } }],
  });
  expect(JSON.stringify(toFilter(changed.mock.calls[1]?.[0]))).not.toContain('within_last_days');
  client.clear();
});
