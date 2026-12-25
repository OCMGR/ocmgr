import { parseSegmentFilter, SEGMENT_FIELDS } from '@ocmgr/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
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
