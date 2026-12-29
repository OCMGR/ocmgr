/**
 * The rule form's Source list comes from the workspace's own connections,
 * so rules copied from Activity can select any connected source kind.
 */
import { act, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Connection } from '../src/api/client.js';
import {
  connectedSources,
  defaultRoutingSource,
  routingSourceGroups,
  uniformSource,
} from '../src/lib/routing-sources.js';
import { mountAt, pickSlackTarget } from './render.js';
import { ACTIVITY, recorded, reset, server } from './server.js';
import { SOURCE_FIXTURES } from './source-fixtures.js';

beforeEach(reset);

const conn = (kind: string, name: string, rest: Partial<Connection> = {}): Connection =>
  ({
    ...SOURCE_FIXTURES[0],
    id: `c-${name}`,
    kind,
    connector: kind,
    name,
    identityCount: 5,
    ...rest,
  }) as Connection;

describe('routing source options', () => {
  it('displays unknown source names literally when they overlap object properties', () => {
    for (const kind of ['constructor', 'toString', '__proto__']) {
      const { other } = routingSourceGroups([], kind);
      expect(other.find((o) => o.value === kind)?.label).toBe(kind);
    }
  });

  it('offers the generic push under its connections’ names, and leaves sinks out', () => {
    const options = connectedSources([
      conn('generic', 'Product webhooks', { identityCount: 40 }),
      conn('piece:hubspot', 'HubSpot'),
      conn('piece:snowflake', 'Snowflake', { direction: 'sink' }),
      conn('slack-export', 'Slack export', { identityCount: 2 }),
      conn('enrichment', 'Enrichment', { identityCount: 90 }),
    ]);
    expect(options).toEqual([
      { value: 'generic', label: 'Push API (Product webhooks, HubSpot)' },
      { value: 'slack', label: 'Slack (Slack export)' },
    ]);
  });

  it('offers the Push API where only a kind stored as generic is connected', () => {
    expect(
      connectedSources([
        conn('slack', 'Slack'),
        conn('tightknit', 'Tightknit', { source: 'generic' }),
      ]),
    ).toEqual([
      { value: 'slack', label: 'Slack' },
      { value: 'generic', label: 'Push API (Tightknit)' },
    ]);
  });

  it('counts the connections whose names would run past the select', () => {
    const names = ['Customer community forum', 'Product feedback board', 'Docs comments'];
    const [option] = connectedSources(names.map((name) => conn('discourse', name)));
    expect(option?.label).toBe('Discourse (Customer community forum and 2 more)');
  });

  it('marks a routing option paused only when all of its feeds are paused', () => {
    const paused = conn('luma', 'Events', { status: 'paused' });
    const other = conn('luma', 'Meetups');
    const active = conn('github', 'GitHub', { identityCount: 1 });
    expect(defaultRoutingSource([paused, active])).toBe('github');
    expect(defaultRoutingSource([paused, other, active])).toBe('luma');
    expect(defaultRoutingSource([paused])).toBe('luma');
    expect(routingSourceGroups([paused], 'luma').connected).toEqual([
      { value: 'luma', label: 'Luma (Events) · Paused' },
    ]);
    expect(connectedSources([paused])[0]?.label).toBe('Luma (Events)');
    expect(routingSourceGroups([paused, other], '').connected[0]?.label).toBe(
      'Luma (Events, Meetups)',
    );
  });

  it('defaults to the busiest connected source, and to GitHub with none', () => {
    expect(defaultRoutingSource([conn('generic', 'Webhooks')])).toBe('generic');
    expect(defaultRoutingSource([])).toBe('github');
  });

  it('lists every unconnected kind, generic included, and keeps a held source', () => {
    const { connected, other } = routingSourceGroups([], 'not-a-source');
    expect(connected).toEqual([]);
    expect(other.map((o) => o.value)).toEqual(expect.arrayContaining(['generic', 'discord']));
    expect(other.find((o) => o.value === 'gainsight-cc')?.label).toBe(
      'Gainsight Customer Communities',
    );
    expect(other.at(-1)).toEqual({ value: 'not-a-source', label: 'not-a-source' });
    expect(other.map((o) => o.value)).not.toContain('enrichment');
  });

  it('names the one source every event in view came from', () => {
    expect(uniformSource([{ source: 'generic' }, { source: 'generic' }])).toBe('generic');
    expect(uniformSource([{ source: 'generic' }, { source: 'github' }])).toBeUndefined();
    expect(uniformSource([])).toBeUndefined();
  });
});

describe('the rule form', () => {
  it('starts a workspace whose people are on the Push API there, not on GitHub', async () => {
    server.use(
      http.get('/v1/connections', () =>
        HttpResponse.json({
          connections: [
            SOURCE_FIXTURES[0],
            conn('generic', 'Docs test webhooks', { identityCount: 60 }),
          ],
        }),
      ),
    );
    mountAt('/settings?section=routing&rule=new');
    const source = await screen.findByLabelText('Source');
    await waitFor(() => expect(source).toHaveValue('generic'));
    const connected = within(source).getByRole('group', { name: 'Connected here' });
    expect(within(connected).getByRole('option', { name: 'Push API (Docs test webhooks)' }));
  });

  it('keeps the selected event on its source when the busiest connection changes', async () => {
    let count = 1;
    server.use(
      http.get('/v1/connections', () =>
        HttpResponse.json({
          connections: [
            conn('github', 'Issues', { identityCount: 20 }),
            conn('slack', 'Team', { identityCount: count }),
          ],
        }),
      ),
    );
    const { user, queryClient } = mountAt('/settings?section=routing&rule=new');
    const source = await screen.findByLabelText('Source');
    await pickSlackTarget(user, 'C0WINS');
    await user.selectOptions(screen.getByLabelText('Event type'), 'issue');
    count = 40;
    await act(() => queryClient.refetchQueries({ queryKey: ['connections'] }));
    await waitFor(() =>
      expect(
        within(source).getByRole('group', { name: 'Connected here' }).querySelector('option'),
      ).toHaveValue('slack'),
    );
    expect(source).toHaveValue('github');
    await user.click(screen.getByRole('button', { name: 'Create rule' }));
    await waitFor(() =>
      expect(
        recorded.find((r) => r.method === 'POST' && r.path === '/v1/routing-rules')?.body,
      ).toMatchObject({ source: 'github', event_types: ['issue'] }),
    );
  });

  it('carries the source of the activity in view into a rule copied from a tag', async () => {
    server.use(
      http.get('/v1/activity', () =>
        HttpResponse.json({
          events: ACTIVITY.slice(0, 2).map((e) => ({ ...e, source: 'generic' })),
          limit: 25,
          total: 2,
          last28Days: 2,
        }),
      ),
    );
    const { user } = mountAt('/activity?tag=act-retries');
    await screen.findAllByText(ACTIVITY[0]?.title ?? '');
    await user.click(await screen.findByRole('button', { name: 'Send these to Slack…' }));
    expect(await screen.findByLabelText('Source')).toHaveValue('generic');
    expect(screen.getByLabelText('Activity tag')).toHaveValue('act-retries');
    await user.type(screen.getByLabelText('Name'), 'Retries');
    await pickSlackTarget(user, 'C0WINS');
    await user.click(screen.getByRole('button', { name: 'Create rule' }));
    await waitFor(() =>
      expect(
        recorded.find((r) => r.path === '/v1/routing-rules' && r.method === 'POST')?.body,
      ).toMatchObject({ source: 'generic', filter: { activity_tags: ['act-retries'] } }),
    );
  });
});

// Invalid conditions and a missing Slack destination must disable Create
// rule and Send a test before either can send an invalid request.
describe('what blocks a rule from saving', () => {
  it('holds Create rule while an empty condition is marked as a conflict', async () => {
    const { user } = mountAt('/settings?section=routing&rule=new');
    await user.click(await screen.findByRole('button', { name: '+ Add condition' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Member' }));
    await user.selectOptions(screen.getByLabelText('Event type'), '__segment');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create rule' })).toBeDisabled());
    expect(screen.getByRole('button', { name: 'Send a test' })).toBeDisabled();
  });

  it('holds both buttons until Slack is connected', async () => {
    server.use(
      http.get('/v1/connections', () =>
        HttpResponse.json({ connections: [conn('generic', 'Webhooks')] }),
      ),
    );
    mountAt('/settings?section=routing&rule=new&member=11111111-1111-4111-8111-111111111111');
    expect(await screen.findByRole('button', { name: 'Create rule' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Send a test' })).toBeDisabled();
  });
});

it('opens the Enters Champions template without a conflicting event chip', async () => {
  const { user } = mountAt('/settings?section=routing');
  const browse = await screen
    .findByRole('button', { name: 'Browse templates →' })
    .catch(() => null);
  if (browse) await user.click(browse);
  await user.click(await screen.findByRole('button', { name: 'Enters Champions → DM me' }));
  expect(await screen.findByLabelText('Event type')).toHaveValue('__segment');
  expect(screen.queryByText(/^Event:/)).toBeNull();
  expect(screen.getByRole('button', { name: 'Create rule' })).toBeEnabled();
});

it('lists any-source event types from connected sources only, saying whose', async () => {
  const { user } = mountAt('/settings?section=routing&rule=new');
  const source = await screen.findByLabelText('Source');
  await user.selectOptions(source, '');
  const types = within(screen.getByLabelText('Event type'))
    .getAllByRole('option')
    .map((o) => o.textContent ?? '');
  expect(types.some((t) => /vanilla|gainsight|bettermode/i.test(t))).toBe(false);
  expect(types).toContain('posts a message (Slack)');
  expect(types).toContain('opens an issue (GitHub)');
});
