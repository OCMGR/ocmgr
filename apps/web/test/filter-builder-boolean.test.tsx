import type { SegmentFieldDescriptor, SegmentFilter } from '@ocmgr/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { expect, it, vi } from 'vitest';
import { toBuilderRoot, toFilter } from '../src/lib/segment-filter.js';
import { FilterBuilder } from '../src/screens/FilterBuilder.js';

const VIP: SegmentFieldDescriptor = {
  id: 'contact.custom.VIP',
  group: 'contact',
  label: 'VIP',
  description: 'A yes/no custom field.',
  type: 'boolean',
  operators: ['is', 'is_empty', 'is_not_empty'],
  example: { field: 'contact.custom.VIP', op: 'is', value: true },
};

function show(value: string | boolean, field = VIP.id) {
  const changed = vi.fn();
  function Editor() {
    const [root, setRoot] = useState(() =>
      toBuilderRoot({ all: [{ field, op: 'is', value }] } as SegmentFilter),
    );
    return (
      <FilterBuilder
        root={root}
        fields={[VIP]}
        referenceLabels={{ [field]: VIP.label }}
        onChange={(next) => {
          changed(toFilter(next));
          setRoot(next);
        }}
      />
    );
  }
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Editor />
    </QueryClientProvider>,
  );
  const select = screen.getByRole('option', { name: 'false' }).closest('select');
  return { changed, select: select as HTMLSelectElement };
}

it.each([
  [true, 'true'],
  [false, 'false'],
  ['yes', 'true'],
  [' NO ', 'false'],
])('shows a saved yes/no value of %j as %s', (value, shown) => {
  expect(show(value).select).toHaveValue(shown);
});

it('asks for a choice when a saved yes/no value is not one, and accepts true', async () => {
  const { changed, select } = show('maybe');
  expect(select).toHaveValue('');
  expect(screen.getByRole('option', { name: 'Choose true or false' })).toBeDisabled();
  await userEvent.selectOptions(select, 'true');
  expect(JSON.stringify(changed.mock.lastCall)).toContain('"value":true');
  expect(select).toHaveValue('true');
});

it('edits a saved field under its current name without losing the pinned id', async () => {
  const id = 'contact.custom.7c6ac7f3-2f77-4ab8-b677-516dfa032857';
  const { changed, select } = show(true, id);
  expect(screen.getByRole('combobox', { name: 'Operator for VIP' })).toBeInTheDocument();
  await userEvent.selectOptions(select, 'false');
  expect(JSON.stringify(changed.mock.lastCall)).toContain(id);
});
