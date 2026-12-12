import { parseSegmentFilter, SEGMENT_FIELDS } from '@ocmgr/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { expect, it, vi } from 'vitest';
import { toBuilderRoot, toFilter } from '../src/lib/segment-filter.js';
import { FilterBuilder } from '../src/screens/FilterBuilder.js';

it('checks ancestor depth costs before changing a child match or adding siblings', async () => {
  const original = parseSegmentFilter({
    not: { all: [{ any: [{ field: 'contact.company', op: 'contains', value: 'Acme' }] }] },
  });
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
