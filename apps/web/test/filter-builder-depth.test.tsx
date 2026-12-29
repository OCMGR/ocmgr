import { parseOrganisationFilter, parseSegmentFilter, SEGMENT_FIELDS } from '@ocmgr/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { expect, it, vi } from 'vitest';
import {
  appendTo,
  emptyGroup,
  toBuilderRoot,
  toFilter,
  wireDepth,
} from '../src/lib/segment-filter.js';
import { FilterBuilder, problemsOnTheRows } from '../src/screens/FilterBuilder.js';

it('preserves direct negations and their row paths at the depth limit', () => {
  const leaf = { field: 'contact.company', op: 'contains', value: 'Acme' };
  const original = parseSegmentFilter({ all: [{ any: [{ not: leaf }, leaf] }] });
  const root = toBuilderRoot(original);
  expect(wireDepth(root)).toBe(4);
  expect(toFilter(root)).toEqual(original);
  expect(problemsOnTheRows('filter.all[0].any[0].not.value: invalid', root)).toBe(true);
  const double = {
    not: { not: { field: 'organisation.search', op: 'contains', value: 'Acme' } },
  } as const;
  const org = toBuilderRoot(double);
  expect(wireDepth(org)).toBe(3);
  expect(parseOrganisationFilter(toFilter(org))).toEqual(double);
});

it('uses not-any only when a second condition is emitted under a direct negation', () => {
  const leaf = { field: 'contact.company', op: 'contains', value: 'Acme' };
  const original = parseSegmentFilter({ not: leaf });
  const root = toBuilderRoot(original);
  const unfinished = appendTo(root, root.id, emptyGroup());
  expect(toFilter(unfinished)).toEqual(original);
  expect(problemsOnTheRows('not.value: invalid', unfinished)).toBe(true);
  const expanded = appendTo(root, root.id, {
    kind: 'condition',
    id: 'new',
    condition: { field: 'contact.is_team', op: 'is', value: true },
  });
  expect(wireDepth(expanded)).toBe(3);
  expect(toFilter(expanded)).toMatchObject({ not: { any: [leaf, { field: 'contact.is_team' }] } });
  expect(problemsOnTheRows('not.any[1].value: invalid', expanded)).toBe(true);
});

it('checks ancestor depth costs before changing a child match or adding siblings', async () => {
  const original = parseSegmentFilter({
    not: { all: [{ any: [{ field: 'contact.company', op: 'contains', value: 'Acme' }] }] },
  });
  expect(problemsOnTheRows('not.all[0].any[0].value: invalid', toBuilderRoot(original))).toBe(true);
  const changed = vi.fn();
  function Editor() {
    const [root, setRoot] = useState(() => toBuilderRoot(original));
    return (
      <FilterBuilder
        root={root}
        fields={SEGMENT_FIELDS}
        onChange={(next) => {
          changed(toFilter(next));
          setRoot(next);
        }}
      />
    );
  }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    <QueryClientProvider client={client}>
      <Editor />
    </QueryClientProvider>,
  );
  const [root, child, inner] = screen.getAllByRole('combobox', {
    name: 'How these conditions combine',
  });
  expect(root).toHaveValue('none');
  expect(child).toHaveValue('all');
  expect(inner).toHaveValue('any');
  const any = within(child as HTMLElement).getByRole('option', { name: 'Match any' });
  expect(any).toBeDisabled();
  // Event-level guard too: a stale UI event must not emit an invalid tree.
  fireEvent.change(child as HTMLElement, { target: { value: 'any' } });
  expect(changed).not.toHaveBeenCalled();
  // Adding a sibling beside the single all-group also adds the parent's any wrapper.
  expect(screen.getAllByRole('button', { name: '+ Condition' }).at(-1)).toBeDisabled();
  const user = userEvent.setup();
  // The deepest group can still change safely; avoid disabling every nested control.
  await user.selectOptions(inner as HTMLElement, 'all');
  expect(changed).toHaveBeenCalledOnce();
  expect(() => parseSegmentFilter(changed.mock.calls[0]?.[0])).not.toThrow();
  client.clear();
});
