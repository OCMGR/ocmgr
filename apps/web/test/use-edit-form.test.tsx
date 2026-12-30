import { act, render, renderHook, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { missingChoice, useEditForm } from '../src/lib/use-edit-form.js';
import { EditConflicts } from '../src/ui/EditConflicts.js';
import { HeldOption } from '../src/ui/HeldOption.js';

const saved = { name: 'One', note: 'Original' };
const initialProps = { id: '1', saved, pending: false };

function editor() {
  return renderHook(({ id, saved, pending }) => useEditForm(id, saved, { pending }), {
    initialProps,
  });
}

it('exposes the original values for just the edited keys until reset', () => {
  const { result, rerender } = editor();
  expect(result.current.expected).toBeUndefined();
  act(() => result.current.change('name', 'Draft'));
  rerender({ ...initialProps, saved: { name: 'Remote', note: 'Unrelated' } });
  expect(result.current.expected).toEqual({ name: 'One' });
  act(() => result.current.resetConflicts());
  expect(result.current.expected).toBeUndefined();
  act(() => result.current.change('name', 'New draft'));
  expect(result.current.expected).toEqual({ name: 'Remote' });
});

it('composes functional changes in one batch under StrictMode', () => {
  const { result } = renderHook(() => useEditForm('one', saved), { reactStrictMode: true });
  act(() => {
    result.current.change('name', (name) => `${name} two`);
    result.current.field('name').setValue((name) => `${name} three`);
  });
  expect(result.current.patch).toEqual({ name: 'One two three' });
});

it('releases a draft when an updater restores the saved value', () => {
  const { result, rerender } = editor();
  act(() => result.current.change('name', 'One!'));
  act(() => result.current.change('name', (name) => name.slice(0, -1)));
  expect(result.current.dirty).toBe(false);
  rerender({ ...initialProps, saved: { ...saved, name: 'New' } });
  expect(result.current.values.name).toBe('New');
});

it('ignores functional changes while pending', () => {
  const { result, rerender } = editor();
  act(() => result.current.change('name', 'Draft'));
  rerender({ ...initialProps, pending: true });
  const blocked = () => {
    throw new Error('Updater called during submission');
  };
  act(() => {
    result.current.change('name', blocked);
    result.current.field('note').setValue(blocked);
  });
  expect(result.current.patch).toEqual({ name: 'Draft' });
});

it('follows untouched fields and releases both reverted and matched edits', () => {
  const { result, rerender } = editor();
  act(() => {
    result.current.change('name', 'Local');
    result.current.change('note', 'New');
    result.current.change('note', 'Original');
  });
  rerender({ ...initialProps, saved: { ...saved, note: 'Remote' } });
  expect(result.current.values).toEqual({ name: 'Local', note: 'Remote' });
  expect(result.current.patch).toEqual({ name: 'Local' });
  rerender({ ...initialProps, saved: { ...saved, name: 'Local' } });
  expect(result.current.dirty).toBe(false);
  rerender(initialProps);
  expect(result.current.values).toEqual(saved);
});

it('names divergent fields and resets just those fields or the entire draft', () => {
  const { result, rerender } = editor();
  act(() => {
    result.current.change('name', 'Local');
    result.current.change('note', 'New');
  });
  const latest = { ...saved, name: 'Remote' };
  rerender({ ...initialProps, saved: latest });
  act(() => result.current.change('name', 'Still local'));
  expect(result.current.conflicts).toEqual(['name']);
  act(result.current.resetConflicts);
  expect(result.current.patch).toEqual({ note: 'New' });
  expect(result.current.values.name).toBe('Remote');
  act(result.current.reset);
  expect(result.current.values).toEqual(latest);
});

it('drops edits on record change and ignores completion from an earlier visit', () => {
  const { result, rerender } = editor();
  act(() => result.current.change('name', 'Old'));
  const finish = result.current.clearSubmitted;
  rerender({ ...initialProps, id: '2' });
  expect(result.current.dirty).toBe(false);
  act(() => result.current.change('name', 'Second'));
  rerender(initialProps);
  expect(result.current.values).toEqual(saved);
  act(() => result.current.change('name', 'New'));
  act(finish);
  expect(result.current.patch).toEqual({ name: 'New' });
});

it('locks during a save, retains a failed edit across a refresh and accepts the normalized retry', () => {
  const { result, rerender } = editor();
  act(() => result.current.change('name', ' local '));
  const latest = { ...saved, note: 'Changed' };
  rerender({ ...initialProps, pending: true, saved: latest });
  act(() => result.current.change('note', 'Blocked'));
  // A rejected request drops pending without acknowledging the submission.
  rerender({ ...initialProps, saved: latest });
  expect(result.current.patch).toEqual({ name: ' local ' });
  const finish = result.current.clearSubmitted;
  rerender({ ...initialProps, pending: true, saved: { ...latest, name: 'Other' } });
  const stored = { ...latest, name: 'Local' };
  rerender({ ...initialProps, saved: stored });
  act(finish);
  expect(result.current.values).toEqual(stored);
  expect(result.current.dirty).toBe(false);
  act(() => result.current.change('name', 'Next'));
  expect(result.current.conflicts).toEqual([]);
});

it('never resurrects a match when another read arrives before save completion', () => {
  const { result, rerender } = editor();
  act(() => result.current.change('name', 'New'));
  const finish = result.current.clearSubmitted;
  rerender({ ...initialProps, pending: true, saved: { ...saved, name: 'New' } });
  rerender({ ...initialProps, pending: true, saved: { ...saved, name: 'Newer' } });
  act(finish);
  expect(result.current.values.name).toBe('Newer');
  expect(result.current.patch).toEqual({});
});

it.each([true, false])(
  'rebases a list during submission and keeps only later edits (edited=%s)',
  (edited) => {
    const { result, rerender } = renderHook(
      (tools: string[]) =>
        useEditForm(
          'gateway',
          { tools },
          {
            equal: {
              tools: (a, b) => a.length === b.length && a.every((tool) => b.includes(tool)),
            },
            merge: {
              tools: (latest, base, draft) => ({
                value: [...latest, ...draft.filter((t) => !base.includes(t))],
              }),
            },
          },
        ),
      { initialProps: ['a', 'b'] },
    );
    act(() => result.current.change('tools', ['b', 'a']));
    expect(result.current.dirty).toBe(false);
    act(() => result.current.change('tools', ['b', 'a', 'local']));
    const finish = result.current.clearSubmitted;
    rerender(['a', 'remote']);
    expect(result.current.values.tools).toEqual(['a', 'remote', 'local']);
    if (edited) act(() => result.current.change('tools', ['a', 'remote', 'later']));
    act(finish);
    expect(result.current.patch).toEqual(edited ? { tools: ['a', 'remote', 'later'] } : {});
  },
);

it('reports unresolved changes from a merge until reset or agreement', () => {
  const { result, rerender } = renderHook(
    (rule: string) =>
      useEditForm(
        'one',
        { rule },
        {
          merge: { rule: (_latest, _base, value) => ({ value, conflict: true }) },
        },
      ),
    { initialProps: 'one' },
  );
  act(() => result.current.change('rule', 'two'));
  rerender('three');
  expect(result.current.conflicts).toEqual(['rule']);
  expect(result.current.patch).toEqual({ rule: 'two' });
  rerender('two');
  expect(result.current.conflicts).toEqual([]);
  rerender('four');
  expect(result.current.values.rule).toBe('four');
});

it('keeps incomplete text while typing without overriding the next refresh', () => {
  const { result, rerender } = renderHook(
    (name: string) =>
      useEditForm(
        'one',
        { name },
        {
          equal: { name: (a, b) => a.trim() === b.trim() },
        },
      ),
    { initialProps: 'First' },
  );
  act(() => result.current.change('name', 'First '));
  expect(result.current.values.name).toBe('First ');
  expect(result.current.patch).toEqual({});
  rerender('Other');
  expect(result.current.values.name).toBe('Other');
});

it('keeps ordered lists ordered by default', () => {
  const { result } = renderHook(() => useEditForm('segment', { statuses: ['a', 'b'] }));
  act(() => result.current.change('statuses', ['b', 'a']));
  expect(result.current.patch.statuses).toEqual(['b', 'a']);
});

it('lists each conflict label once, in first-seen order', () => {
  render(
    <EditConflicts
      conflicts={['audienceRoot', 'name', 'segmentId']}
      labels={{ audienceRoot: 'Audience', name: 'Name', segmentId: 'Audience' }}
      reset={() => {}}
      disabled={false}
    />,
  );
  expect(screen.getByRole('alert')).toHaveTextContent('Audience, Name changed elsewhere.');
});

it('shows a removed choice without substituting the first option', () => {
  function Picker({ ids }: { ids: string[] }) {
    const form = useEditForm('one', { id: 'b' });
    const value = form.values.id;
    return (
      <select value={value} onChange={(e) => form.change('id', e.target.value)}>
        {missingChoice(value, ids) && (
          <option value={value} disabled>
            Unavailable
          </option>
        )}
        {ids.map((id) => (
          <option key={id} value={id}>
            {id}
          </option>
        ))}
      </select>
    );
  }
  const { rerender } = render(<Picker ids={['a', 'b']} />);
  rerender(<Picker ids={['a']} />);
  expect(screen.getByRole('combobox')).toHaveValue('b');
  expect(screen.getByRole('option', { name: 'Unavailable' })).toBeDisabled();
});

it('compares rebuilt JSON structurally and keeps list order significant', () => {
  const { result, rerender } = renderHook(
    (items: string[]) => useEditForm('a', { filter: { items, limit: 5 } }),
    { initialProps: ['a', 'b'] },
  );
  act(() => result.current.change('filter', { limit: 5, items: ['b', 'a'] }));
  rerender(['a', 'b']);
  expect(result.current.conflicts).toEqual([]);
  expect(result.current.dirty).toBe(true);
  rerender(['b', 'a']);
  expect(result.current.dirty).toBe(false);
  rerender(['c']);
  expect(result.current.values.filter.items).toEqual(['c']);
});

it('takes normalized server values as the new base even after an intervening refresh', () => {
  const { result, rerender } = renderHook((tags: string[]) => useEditForm('a', { tags }), {
    initialProps: ['x'],
  });
  act(() => result.current.change('tags', [' B', 'A']));
  const done = result.current.clearSubmitted;
  rerender(['x', 'y']);
  rerender(['a', 'b']);
  act(done);
  expect(result.current.dirty).toBe(false);
  expect(result.current.conflicts).toEqual([]);
  expect(result.current.values.tags).toEqual(['a', 'b']);
});

it('keeps the held ID neutral until a successful list confirms its absence', () => {
  function Picker({ loaded, ids }: { loaded: boolean; ids: string[] }) {
    return (
      <select value="held" onChange={() => {}}>
        <option value="">Any tag</option>
        <HeldOption value="held" choices={ids} loaded={loaded} />
        {ids.map((id) => (
          <option key={id} value={id}>
            Found
          </option>
        ))}
      </select>
    );
  }
  const { rerender } = render(<Picker loaded={false} ids={[]} />);
  const select = screen.getByRole('combobox');
  expect(select).toHaveDisplayValue('held');
  rerender(<Picker loaded ids={[]} />);
  expect(select).toHaveDisplayValue('held (unavailable)');
  rerender(<Picker loaded ids={['held']} />);
  expect(select).toHaveDisplayValue('Found');
  expect(screen.getAllByRole('option')).toHaveLength(2);
});
