import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useRowLinks } from '../src/ui/useRowLinks.js';

/**
 * The hook's cell boundaries: a name cell also holding a button, an actions
 * cell of buttons only, and the row's checkbox.
 */
function Table({ opened }: { opened: (row: string) => void }) {
  const body = useRowLinks();
  return (
    <table>
      <tbody ref={body}>
        {['one', 'two'].map((row) => (
          <tr key={row} data-testid={`row-${row}`}>
            <td data-testid={`check-${row}`}>
              <input type="checkbox" data-row-select aria-label={`Select ${row}`} />
            </td>
            <td data-testid={`name-${row}`}>
              <a
                href={`#${row}`}
                data-row-link
                onClick={(event) => {
                  event.preventDefault();
                  opened(row);
                }}
              >
                Row {row}
              </a>
              <span>metadata for {row}</span>
              <button type="button">Copy {row}</button>
            </td>
            <td data-testid={`actions-${row}`}>
              <button type="button">Verify {row}</button>
              <select aria-label={`Status ${row}`}>
                <option>a</option>
              </select>
              <input
                type="checkbox"
                role="switch"
                aria-checked="false"
                aria-label={`Enabled ${row}`}
              />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

it('opens the row from a cell that also holds a button, but not from the button', () => {
  const opened = vi.fn();
  render(<Table opened={opened} />);
  fireEvent.click(screen.getByText('metadata for one'));
  expect(opened).toHaveBeenCalledWith('one');
  // The cell itself, its padding: still the row, since it is not only a control.
  fireEvent.click(screen.getByTestId('name-one'));
  expect(opened).toHaveBeenCalledTimes(2);
  opened.mockClear();
  fireEvent.click(screen.getByRole('button', { name: 'Copy one' }));
  fireEvent.click(screen.getByRole('button', { name: 'Verify one' }));
  // A cell of nothing but controls: its padding is aimed at them.
  fireEvent.click(screen.getByTestId('check-one'));
  fireEvent.click(screen.getByTestId('actions-one'));
  expect(opened).not.toHaveBeenCalled();
});

it('walks rows only from the row link, the row checkbox or a plain cell', () => {
  render(<Table opened={() => {}} />);
  const [first, second] = screen.getAllByRole('link');
  // A focused button or select keeps its arrow keys.
  for (const control of [
    screen.getByRole('button', { name: 'Verify one' }),
    screen.getByRole('button', { name: 'Copy one' }),
    screen.getByRole('combobox', { name: 'Status one' }),
    // A checkbox that is not the row's selection box keeps its keys.
    screen.getByRole('switch', { name: 'Enabled one' }),
  ]) {
    control.focus();
    fireEvent.keyDown(control, { key: 'ArrowDown' });
    expect(control).toHaveFocus();
  }
  first?.focus();
  fireEvent.keyDown(first as HTMLElement, { key: 'ArrowDown' });
  expect(second).toHaveFocus();
  const checkbox = screen.getByRole('checkbox', { name: 'Select two' });
  checkbox.focus();
  fireEvent.keyDown(checkbox, { key: 'Home' });
  expect(first).toHaveFocus();
  // A key from a non-interactive part of the row walks too.
  fireEvent.keyDown(screen.getByText('metadata for one'), { key: 'End' });
  expect(second).toHaveFocus();
});
