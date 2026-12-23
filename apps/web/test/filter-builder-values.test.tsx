import { parseSegmentFilter, SEGMENT_FIELDS } from '@ocmgr/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { toBuilderRoot } from '../src/lib/segment-filter.js';
import { FilterBuilder } from '../src/screens/FilterBuilder.js';

it.each([
  [' NO ', 'false'],
  ['0', 'false'],
  ['f', 'false'],
  ['false', 'false'],
  ['yes', 'true'],
  [' T ', 'true'],
  ['1', 'true'],
  ['TRUE', 'true'],
  ['unknown', 'unknown'],
  [false, 'false'],
] as const)('shows the saved custom flag %j as %s', (value, expected) => {
  const flag = { field: 'contact.custom.VIP', op: 'is', value } as const;
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <FilterBuilder
        root={toBuilderRoot(parseSegmentFilter(flag))}
        fields={[
          {
            id: flag.field,
            group: 'contact',
            label: 'VIP',
            type: 'boolean',
            operators: ['is'],
            description: 'VIP',
            example: flag,
          },
        ]}
        onChange={vi.fn()}
      />
    </QueryClientProvider>,
  );
  expect(screen.getByLabelText('Value for VIP')).toHaveValue(expected);
  client.clear();
});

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
