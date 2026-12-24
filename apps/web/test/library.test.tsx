import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createRef } from 'react';
import { expect, it, vi } from 'vitest';
import { Callout } from '../src/ui/Callout.js';
import { Card, PropertyRow } from '../src/ui/Card.js';
import { Checkbox } from '../src/ui/Checkbox.js';
import { DetailHero } from '../src/ui/DetailHero.js';
import { Disclosure } from '../src/ui/Disclosure.js';
import { FactList, FactRow } from '../src/ui/Facts.js';
import { Field, Select, Textarea } from '../src/ui/Field.js';
import { InlineMarkdown } from '../src/ui/InlineMarkdown.js';
import { LoadError } from '../src/ui/LoadError.js';
import { IconButton, Menu, MenuItem, MoreIcon } from '../src/ui/primitives.js';
import { RadioCard } from '../src/ui/RadioCard.js';
import { SectionHeading } from '../src/ui/SectionHeading.js';
import { SettingsSection } from '../src/ui/SettingsSection.js';
import {
  CellAnchor,
  GroupHead,
  Table,
  TableBody,
  TableFooter,
  TableHead,
  TableRow,
  Td,
  Th,
} from '../src/ui/Table.js';
import { Tab, TabBar } from '../src/ui/Tabs.js';
import { Toolbar } from '../src/ui/Toolbar.js';

it('marks the current tab and includes the count in the button name', async () => {
  const pick = vi.fn();
  render(
    <TabBar label="Source sections">
      <Tab selected onClick={() => pick('overview')}>
        Overview
      </Tab>
      <Tab selected={false} count={12} onClick={() => pick('runs')}>
        Runs
      </Tab>
    </TabBar>,
  );
  const nav = screen.getByRole('navigation', { name: 'Source sections' });
  expect(within(nav).getByRole('button', { name: 'Overview' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await userEvent.click(within(nav).getByRole('button', { name: 'Runs 12' }));
  expect(pick).toHaveBeenCalledWith('runs');
});

it('names a select and a textarea and keeps them native', async () => {
  render(
    <>
      <Select label="Source" defaultValue="slack">
        <option value="all">All sources</option>
        <option value="slack">Slack</option>
      </Select>
      <Textarea aria-label="What it is for" />
    </>,
  );
  const source = screen.getByRole('combobox', { name: 'Source' });
  expect(source).toHaveValue('slack');
  expect(source).toHaveClass('cursor-pointer', 'disabled:cursor-not-allowed');
  expect(screen.getByRole('textbox', { name: 'What it is for' })).toHaveAttribute('rows', '3');
});

it('keeps hints and descriptions out of names and preserves existing descriptions', async () => {
  render(
    <>
      <p id="scope">This workspace only.</p>
      <Field label="Name" hint="Shown in Settings.">
        <input aria-describedby="scope" />
      </Field>
      <Field label="No reply after" hint="1 to 168.">
        <input type="number" aria-label="No reply after hours" />
      </Field>
      <Field label="Window" hint="In days.">
        <div>
          <input />
        </div>
      </Field>
      <Checkbox
        label="Include team"
        description="Staff count in totals."
        aria-describedby="scope"
      />
      <Checkbox aria-label="Select all" description="On this page." />
    </>,
  );
  expect(screen.getByRole('textbox', { name: 'Name' })).toHaveAccessibleDescription(
    'This workspace only. Shown in Settings.',
  );
  expect(
    screen.getByRole('spinbutton', { name: 'No reply after hours' }),
  ).toHaveAccessibleDescription('1 to 168.');
  expect(screen.getByText('In days.')).not.toHaveAttribute('aria-hidden');
  const box = screen.getByRole('checkbox', { name: 'Include team' });
  expect(box).toHaveAccessibleDescription('This workspace only. Staff count in totals.');
  await userEvent.click(box);
  expect(box).toBeChecked();
  expect(screen.getByRole('checkbox', { name: 'Select all' })).toHaveAccessibleDescription(
    'On this page.',
  );
});

it('selects one radio card at a time by click and arrow keys', async () => {
  const user = userEvent.setup();
  render(
    <fieldset>
      <legend>Agent privacy</legend>
      <p id="scope">Email addresses.</p>
      <RadioCard
        name="privacy"
        value="masked"
        title="Masked"
        defaultChecked
        aria-describedby="scope"
        description="Show initials."
        example="p•••@lattice.dev"
      />
      <RadioCard name="privacy" value="hidden" title="Hidden" />
    </fieldset>,
  );
  const masked = screen.getByRole('radio', { name: 'Masked' });
  const hidden = screen.getByRole('radio', { name: 'Hidden' });
  expect(masked).toHaveAccessibleDescription('Email addresses. Show initials. p•••@lattice.dev');
  expect(masked).toBeChecked();
  await user.click(hidden);
  expect(hidden).toBeChecked();
  expect(masked).not.toBeChecked();
  await user.keyboard('{ArrowLeft}');
  expect(masked).toHaveFocus();
  expect(masked).toBeChecked();
  expect(hidden).not.toBeChecked();
});

it('shows an empty fact as Add… only when a person can fill it', async () => {
  const add = vi.fn();
  render(
    <Card heading={<SectionHeading level="card" title="Profile" count={3} />}>
      <PropertyRow label="Title">Staff engineer</PropertyRow>
      <PropertyRow label="Location" onAdd={add} addLabel="Add location" />
      <PropertyRow label="First seen">{null}</PropertyRow>
    </Card>,
  );
  expect(screen.getByRole('heading', { level: 3, name: 'Profile' })).toBeVisible();
  expect(screen.getByText('Staff engineer')).toHaveAttribute('title', 'Staff engineer');
  await userEvent.click(screen.getByRole('button', { name: 'Add location' }));
  expect(add).toHaveBeenCalled();
  expect(screen.getByText('—')).toBeVisible();
});

it('forwards the body and checkbox refs for an inert list and partial selection', () => {
  const body = createRef<HTMLTableSectionElement>();
  const box = createRef<HTMLInputElement>();
  render(
    <Table label="Members" framed className="members" frameClassName="frame">
      <TableHead sticky>
        <Th>
          <Checkbox ref={box} aria-label="Select page" />
        </Th>
      </TableHead>
      <TableBody ref={body} inert className="opacity-50" />
    </Table>,
  );
  const table = screen.getByRole('table');
  expect(table).toHaveClass('members');
  expect(table.parentElement).toHaveClass('frame', 'overflow-clip');
  expect(body.current).toHaveAttribute('inert');
  expect(body.current).toHaveClass('opacity-50');
  if (!box.current) throw new Error('Missing checkbox ref');
  box.current.indeterminate = true;
  expect(screen.getByRole('checkbox', { name: 'Select page' })).toBePartiallyChecked();
});

it('draws a table with a sorted column, two row groups, a selected row and a footer', () => {
  render(
    <Table label="Members">
      <TableHead>
        <Th>Person</Th>
        <Th align="right" sorted="descending" width="w-[96px]">
          Activity
        </Th>
      </TableHead>
      <TableBody>
        <GroupHead label="Champions" count={412} colSpan={2} />
        <TableRow selected>
          <Td kind="anchor">
            <CellAnchor secondary="Staff engineer">Priya Raghunathan</CellAnchor>
          </Td>
          <Td kind="figure" align="right">
            256
          </Td>
        </TableRow>
      </TableBody>
      <TableBody>
        <GroupHead label="New members" colSpan={2} />
        <TableRow>
          <Td colSpan={2}>Alex</Td>
        </TableRow>
      </TableBody>
      <TableFooter colSpan={2}>50 of 4,718 loaded</TableFooter>
    </Table>,
  );
  const table = screen.getByRole('table', { name: 'Members' });
  expect(within(table).getByRole('columnheader', { name: /Activity/ })).toHaveAttribute(
    'aria-sort',
    'descending',
  );
  const groups = within(table).getAllByRole('rowheader');
  expect(groups).toHaveLength(2);
  for (const head of groups) expect(head).toHaveAttribute('scope', 'rowgroup');
  expect(groups[0]?.closest('tbody')).not.toBe(groups[1]?.closest('tbody'));
  const row = within(table).getByRole('row', { name: /Priya/ });
  expect(row).toHaveAttribute('data-selected', 'true');
  expect(row).not.toHaveAttribute('aria-selected');
  expect(row).toHaveTextContent('256');
  expect(within(row).getByText('Staff engineer')).toHaveAttribute('title', 'Staff engineer');
  expect(within(table).getByText('50 of 4,718 loaded')).toBeVisible();
});

it('says what failed in the same words everywhere, with Try again', async () => {
  const retry = vi.fn();
  render(<LoadError what="deliveries" onRetry={retry} />);
  expect(screen.getByRole('alert').textContent).toBe('Couldn’t load deliveries.');
  await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(retry).toHaveBeenCalled();
});

it('adds the server’s own reason to a failed load when given one', () => {
  render(<LoadError what="notes" reason="You need read access." />);
  expect(screen.getByRole('alert').textContent).toBe('Couldn’t load notes. You need read access.');
});

it('wraps what a cut would hide: hero facts, and cells of chips', () => {
  render(
    <>
      <DetailHero name="Acme" meta={<span>acme.com · ~4,200 employees</span>} />
      <Table label="Key people">
        <TableBody>
          <TableRow>
            <Td>Priya</Td>
            <Td wrap>champion #1 active</Td>
          </TableRow>
        </TableBody>
      </Table>
    </>,
  );
  expect(screen.getByText(/employees/).closest('.truncate')).toBeNull();
  expect(screen.getByRole('cell', { name: 'Priya' })).toHaveClass('truncate');
  expect(screen.getByRole('cell', { name: 'champion #1 active' })).toHaveClass('whitespace-normal');
});

it('folds optional settings away until asked', async () => {
  render(
    <Disclosure title="Connection settings" meta="Slack">
      <p>Webhooks</p>
    </Disclosure>,
  );
  expect(screen.getByText('Webhooks')).not.toBeVisible();
  await userEvent.click(screen.getByText('Connection settings'));
  expect(screen.getByText('Webhooks')).toBeVisible();
});

it('lays out page structure: toolbar, hero, settings section, callout, icon button', () => {
  render(
    <>
      <h1>Members</h1>
      <Toolbar end={<IconButton label="More actions" icon={<MoreIcon />} />}>
        <span>Community</span>
      </Toolbar>
      <DetailHero name="Priya Raghunathan" meta="Staff engineer at Lattice" />
      <SettingsSection title="Your team" description="Keep your staff out of counts." id="team">
        <span>lattice.dev</span>
      </SettingsSection>
      <Callout
        tone="attention"
        title="Slack token expired"
        detail="Routing paused."
        action={<button type="button">Reconnect</button>}
      />
    </>,
  );
  expect(screen.getByRole('group', { name: 'Filters' })).toBeVisible();
  expect(screen.getByRole('button', { name: 'More actions' })).toHaveAttribute('type', 'button');
  expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('Members');
  expect(screen.getByRole('heading', { level: 2, name: 'Priya Raghunathan' })).toBeVisible();
  expect(screen.getByRole('region', { name: 'Your team' })).toHaveTextContent('lattice.dev');
  const alert = screen.getByRole('alert');
  expect(alert).toHaveTextContent('Slack token expired');
  expect(alert).toHaveTextContent('Routing paused.');
  expect(alert).not.toHaveTextContent('Reconnect');
  expect(screen.getByRole('button', { name: 'Reconnect' })).toBeVisible();
});

it('lets a standalone hero own the page heading', () => {
  render(<DetailHero as="h1" name="Slack" />);
  expect(screen.getByRole('heading', { level: 1 })).toHaveAccessibleName('Slack');
});

it('starts every menu label at the same edge, with the tick before a trailing count', async () => {
  render(
    <Menu label="Saved segments">
      {() => (
        <>
          <MenuItem selected trailing={2} onClick={() => {}}>
            Champions
          </MenuItem>
          <MenuItem selected={false} trailing={0} onClick={() => {}}>
            Newcomers
          </MenuItem>
          <MenuItem onClick={() => {}}>New segment</MenuItem>
        </>
      )}
    </Menu>,
  );
  await userEvent.click(screen.getByRole('button', { name: 'Saved segments' }));
  const menu = within(screen.getByRole('menu'));
  // Choices say whether they are picked. An action isn't a choice.
  const action = menu.getByRole('menuitem', { name: 'New segment' });
  expect(action).not.toHaveAttribute('aria-checked');
  const rows = [...menu.getAllByRole('menuitemradio'), action];
  expect(rows.map((row) => row.firstElementChild?.textContent)).toEqual([
    'Champions',
    'Newcomers',
    'New segment',
  ]);
  expect(rows.map((row) => row.lastElementChild?.textContent)).toEqual(['2', '0', 'New segment']);
  expect(rows.map((row) => row.querySelector('.icon-swap')?.getAttribute('data-shown'))).toEqual([
    'true',
    'false',
    undefined,
  ]);
});

it('formats inline Markdown in a shared description and leaves other text alone', () => {
  const { container } = render(
    <InlineMarkdown>
      {'Any **verified** address of *your* people: `organisation.*` is the derived one, 2 * 3.'}
    </InlineMarkdown>,
  );
  expect(container).toHaveTextContent(
    'Any verified address of your people: organisation.* is the derived one, 2 * 3.',
  );
  expect(container.querySelector('strong')).toHaveTextContent('verified');
  expect(container.querySelector('em')).toHaveTextContent('your');
  expect(container.querySelector('code')).toHaveTextContent('organisation.*');
});

it('lists facts and leaves out the ones nobody knows', () => {
  render(
    <FactList>
      <FactRow label="Attempts">{0}</FactRow>
      <FactRow label="Response code">{undefined}</FactRow>
      <FactRow label="Reason">{''}</FactRow>
    </FactList>,
  );
  expect(screen.getAllByRole('term').map((term) => term.textContent)).toEqual(['Attempts']);
  expect(screen.getByRole('definition')).toHaveTextContent('0');
});
