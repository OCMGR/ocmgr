import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { Callout } from '../src/ui/Callout.js';
import { Card, PropertyRow } from '../src/ui/Card.js';
import { Checkbox } from '../src/ui/Checkbox.js';
import { DetailHero } from '../src/ui/DetailHero.js';
import { Disclosure } from '../src/ui/Disclosure.js';
import { Select, Textarea } from '../src/ui/Field.js';
import { LoadError } from '../src/ui/LoadError.js';
import { IconButton, MoreIcon } from '../src/ui/primitives.js';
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

it('marks the current tab and keeps its count out of the label text', async () => {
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
  expect(screen.getByRole('combobox', { name: 'Source' })).toHaveValue('slack');
  expect(screen.getByRole('textbox', { name: 'What it is for' })).toHaveAttribute('rows', '3');
});

it('labels a checkbox with its words and a radio card with its title', async () => {
  render(
    <>
      <Checkbox label="Include team" description="Staff count in totals." />
      <fieldset>
        <legend>Agent privacy</legend>
        <RadioCard name="privacy" value="masked" title="Masked" readOnly checked />
      </fieldset>
    </>,
  );
  const box = screen.getByRole('checkbox', { name: /Include team/ });
  await userEvent.click(box);
  expect(box).toBeChecked();
  expect(screen.getByRole('radio', { name: /Masked/ })).toBeChecked();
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
  await userEvent.click(screen.getByRole('button', { name: 'Add location' }));
  expect(add).toHaveBeenCalled();
  expect(screen.getByText('—')).toBeVisible();
});

it('draws a table with a sorted column, a group, a selected row and a footer', () => {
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
      <TableFooter colSpan={2}>50 of 4,718 loaded</TableFooter>
    </Table>,
  );
  const table = screen.getByRole('table', { name: 'Members' });
  expect(within(table).getByRole('columnheader', { name: /Activity/ })).toHaveAttribute(
    'aria-sort',
    'descending',
  );
  expect(within(table).getByRole('row', { selected: true })).toHaveTextContent('256');
  expect(within(table).getByText('50 of 4,718 loaded')).toBeVisible();
});

it('says what failed in the same words everywhere, with Try again', async () => {
  const retry = vi.fn();
  render(<LoadError what="deliveries" onRetry={retry} />);
  expect(screen.getByRole('alert')).toHaveTextContent('Couldn’t load deliveries.');
  await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(retry).toHaveBeenCalled();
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
      <Toolbar end={<IconButton label="More actions" icon={<MoreIcon />} />}>
        <span>Community</span>
      </Toolbar>
      <DetailHero name="Priya Raghunathan" meta="Staff engineer at Lattice" />
      <SettingsSection title="Your team" description="Keep your staff out of counts." id="team">
        <span>lattice.dev</span>
      </SettingsSection>
      <Callout tone="attention" title="Slack token expired" detail="Routing paused." />
    </>,
  );
  expect(screen.getByRole('toolbar', { name: 'Filters' })).toBeVisible();
  expect(screen.getByRole('button', { name: 'More actions' })).toBeVisible();
  expect(screen.getByRole('heading', { level: 1, name: 'Priya Raghunathan' })).toBeVisible();
  expect(screen.getByRole('region', { name: 'Your team' })).toHaveTextContent('lattice.dev');
  expect(screen.getByRole('alert')).toHaveTextContent('Slack token expired');
});
