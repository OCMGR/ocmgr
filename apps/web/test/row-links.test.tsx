import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, it, vi } from 'vitest';
import { Table, TableBody, TableRow, Td } from '../src/ui/Table.js';
import { useRowLinks } from '../src/ui/useRowLinks.js';
import { mountAt } from './render.js';
import { reset } from './server.js';

beforeEach(reset);
for (const [path, name, destination] of [
  ['/members', 'Priya Raghunathan', '/members/mem-1'],
  ['/organisations', 'Lattice', '/organisations/domain%3Alattice.com'],
] as const) {
  it(`${path}: delegates row clicks but leaves checkboxes alone`, async () => {
    const { router, user } = mountAt(path);
    const row = (await screen.findByText(name)).closest('tr') as HTMLTableRowElement;
    expect(row).toHaveClass('cursor-pointer');
    expect(row.querySelector('[data-row-link]')).toHaveAttribute('href', destination);
    await user.click(within(row).getByRole('checkbox'));
    expect(router.state.location.pathname).toBe(path);
    expect(within(row).getByRole('checkbox')).toBeChecked();
    await user.click(row.cells[row.cells.length - 1] as HTMLTableCellElement);
    await waitFor(() =>
      expect(decodeURIComponent(router.state.location.pathname)).toBe(
        decodeURIComponent(destination),
      ),
    );
  });

  it(`${path}: walks row anchors with the keyboard without capturing controls`, async () => {
    mountAt(path);
    const row = (await screen.findByText(name)).closest('tr') as HTMLTableRowElement;
    const links = [
      ...(row.parentElement?.querySelectorAll<HTMLAnchorElement>('[data-row-link]') ?? []),
    ];
    links[0]?.focus();
    fireEvent.keyDown(links[0] as HTMLAnchorElement, { key: 'ArrowDown' });
    expect(links[Math.min(1, links.length - 1)]).toHaveFocus();
    fireEvent.keyDown(links[Math.min(1, links.length - 1)] as HTMLAnchorElement, { key: 'Home' });
    expect(links[0]).toHaveFocus();
  });

  it(`${path}: walks from any focused element in a row, not only its anchor`, async () => {
    mountAt(path);
    const row = (await screen.findByText(name)).closest('tr') as HTMLTableRowElement;
    const rows = [...(row.parentElement?.querySelectorAll('tr') ?? [])].filter((r) =>
      r.querySelector('[data-row-link]'),
    );
    const at = rows.indexOf(row);
    // The row's checkbox is focused, as it is after somebody ticks it; ↓ goes
    // to the next row's anchor (this row's own, on a one-row page) rather than
    // doing nothing.
    const checkbox = within(row).getByRole('checkbox');
    checkbox.focus();
    fireEvent.keyDown(checkbox, { key: 'ArrowDown' });
    expect(rows[Math.min(at + 1, rows.length - 1)]?.querySelector('[data-row-link]')).toHaveFocus();
  });

  it(`${path}: a click in the checkbox cell's padding is aimed at the checkbox, not the row`, async () => {
    const { router } = mountAt(path);
    const row = (await screen.findByText(name)).closest('tr') as HTMLTableRowElement;
    const checkbox = within(row).getByRole('checkbox');
    const cell = checkbox.closest('td') as HTMLTableCellElement;
    fireEvent.click(cell);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(router.state.location.pathname).toBe(path);
  });

  it(`${path}: only a selection inside the clicked row holds the click back`, async () => {
    const { router } = mountAt(path);
    const row = (await screen.findByText(name)).closest('tr') as HTMLTableRowElement;
    const selection = window.getSelection() as Selection;

    // Text selected in this row: the click ended a drag, and is not a request
    // to leave the page.
    selection.removeAllRanges();
    const inRow = document.createRange();
    inRow.selectNodeContents(within(row).getByText(name));
    selection.addRange(inRow);
    expect(selection.toString()).toBe(name);
    fireEvent.click(row.cells[row.cells.length - 1] as HTMLTableCellElement);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(router.state.location.pathname).toBe(path);

    // Text selected somewhere else on the page says nothing about this row.
    selection.removeAllRanges();
    const head = row.closest('table')?.tHead as HTMLElement;
    const elsewhere = document.createRange();
    elsewhere.selectNodeContents(head);
    selection.addRange(elsewhere);
    expect(selection.toString()).not.toBe('');
    fireEvent.click(row.cells[row.cells.length - 1] as HTMLTableCellElement);
    await waitFor(() =>
      expect(decodeURIComponent(router.state.location.pathname)).toBe(
        decodeURIComponent(destination),
      ),
    );
    selection.removeAllRanges();
  });
}

it('opens a segment from outside its name', async () => {
  const { router, user } = mountAt('/segments');
  const row = (await screen.findByText('Meetup speakers')).closest('tr') as HTMLTableRowElement;
  expect(row).toHaveClass('cursor-pointer');
  await user.click(row.cells[1] as HTMLTableCellElement);
  await waitFor(() =>
    // An existing segment opens on its Members tab, so the link names no tab.
    expect(router.state.location.search).toEqual({ open: 'seg-2' }),
  );
});

it('walks source links in both directions across health groups', async () => {
  const { user } = mountAt('/sources');
  const table = await screen.findByRole('table', { name: 'Connected sources and their health' });
  const [attention, others] = await within(table).findAllByRole('rowheader');
  const first = attention?.closest('tbody');
  const second = others?.closest('tbody');
  expect(first).not.toBe(second);
  const lastAttention = first?.querySelector<HTMLAnchorElement>('tr:last-child a[data-row-link]');
  const next = second?.querySelector<HTMLAnchorElement>('a[data-row-link]');
  lastAttention?.focus();
  await user.keyboard('{ArrowDown}');
  expect(next).toHaveFocus();
  await user.keyboard('{ArrowUp}');
  expect(lastAttention).toHaveFocus();
});

it('opens a source from anywhere on its row, through the name’s own link', async () => {
  const { router, user } = mountAt('/sources');
  const row = (await screen.findByTestId('source-c2')) as HTMLTableRowElement;
  expect(row).toHaveClass('cursor-pointer');
  // The name is the row's anchor: a real link to the source's page, so
  // ⌘-click and copy-link work and `useRowLinks` has something to delegate to.
  const name = within(row).getByRole('link', { name: 'GitHub' });
  expect(name).toHaveAttribute('data-row-link');
  expect(name).toHaveAttribute('href', '/sources/c2');
  // A click on the Health cell — not on the name — opens the page.
  await user.click(row.cells[2] as HTMLTableCellElement);
  await waitFor(() => expect(router.state.location.pathname).toBe('/sources/c2'));
  expect(await screen.findByRole('heading', { name: 'GitHub', level: 1 })).toBeVisible();
});

it('opens a row whose link is a button, from anywhere in the row and from the keyboard', async () => {
  const open = vi.fn();
  function Rows() {
    const ref = useRowLinks();
    return (
      <Table label="Deliveries" ref={ref}>
        <TableBody>
          {['First', 'Second'].map((name) => (
            <TableRow key={name}>
              <Td kind="anchor">
                <button type="button" data-row-link onClick={() => open(name)}>
                  {name}
                </button>
              </Td>
              <Td>Received</Td>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    );
  }
  const user = userEvent.setup();
  render(<Rows />);
  await user.click(screen.getAllByText('Received')[1] as HTMLElement);
  expect(open.mock.calls).toEqual([['Second']]);
  await user.click(screen.getByRole('button', { name: 'First' }));
  expect(open.mock.calls).toEqual([['Second'], ['First']]);
  screen.getByRole('button', { name: 'First' }).focus();
  await user.keyboard('{ArrowDown}');
  expect(screen.getByRole('button', { name: 'Second' })).toHaveFocus();
});
