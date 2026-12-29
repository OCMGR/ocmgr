/** Faults found walking every section of the docs in the browser on 28 December 2026. */
import { SEGMENT_FIELDS } from '@ocmgr/core';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eventVerb, SOURCE_TYPES, typeOptions } from '../src/lib/activity-types.js';
import { FieldPicker } from '../src/screens/FilterBuilder.js';
import { presentVerb } from '../src/screens/settings/routing.js';
import { mountAt } from './render.js';
import { reset, server, setAuth } from './server.js';
import { SOURCE_FIXTURES } from './source-fixtures.js';

beforeEach(reset);

describe('a viewer is offered only what a viewer can do', () => {
  beforeEach(() => setAuth({ role: 'viewer' }));

  it('leaves the export and row selection off Members', async () => {
    mountAt('/members');
    await screen.findByRole('link', { name: /Priya Raghunathan/ });
    expect(screen.queryByText('Export')).toBeNull();
    expect(screen.queryByRole('checkbox', { name: /^Select / })).toBeNull();
  });

  it('shows activity tags without a way to remove them', async () => {
    mountAt('/activity?view=all');
    await screen.findAllByRole('article');
    expect(screen.queryByRole('button', { name: /^Remove activity tag/ })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: /^Select / })).toBeNull();
  });
});

it('keeps the export and row selection on Members for somebody who can write', async () => {
  setAuth({ role: 'member' });
  mountAt('/members');
  await screen.findByRole('link', { name: /Priya Raghunathan/ });
  expect(screen.getByText('Export')).toBeVisible();
  expect(screen.getByRole('checkbox', { name: 'Select everyone on this page' })).toBeVisible();
});

describe('the source that holds activity added by hand', () => {
  const generic = SOURCE_FIXTURES.find((c) => c.id === 'c-generic');
  const serve = (config: Record<string, unknown>) =>
    server.use(
      http.get('/v1/connections', () =>
        HttpResponse.json({ connections: [{ ...generic, name: 'Manual' }] }),
      ),
      http.get('/v1/connections/:id', () =>
        HttpResponse.json({
          id: 'c-generic',
          kind: 'generic',
          name: 'Manual',
          credentials: [],
          config,
          status: 'active',
          auth: { kind: 'none' },
          inbound: { last24h: 0, failed: 0, lastReceivedAt: null, lastProcessedAt: null },
        }),
      ),
    );

  it('has no webhook address to set up', async () => {
    serve({ manual: true });
    mountAt('/sources/c-generic');
    await screen.findByRole('link', { name: /setup guide/ });
    expect(screen.queryByRole('button', { name: 'Get URL' })).toBeNull();
  });

  it('keeps the address of a push source somebody named Manual', async () => {
    serve({ mapping: 'generic-users-activities' });
    mountAt('/sources/c-generic');
    expect(await screen.findByRole('button', { name: 'Get URL' })).toBeVisible();
  });
});

describe('the condition picker', () => {
  const open = async () => {
    const onPick = vi.fn();
    const submit = vi.fn((event: Event) => event.preventDefault());
    const user = userEvent.setup();
    render(
      <form onSubmit={(event) => submit(event.nativeEvent)}>
        <FieldPicker fields={SEGMENT_FIELDS} onPick={onPick} />
      </form>,
    );
    await user.click(screen.getByRole('button', { name: '+ Condition' }));
    return { onPick, submit, user };
  };

  it('takes the first match on Enter without submitting the form around it', async () => {
    const { onPick, submit, user } = await open();
    await user.type(screen.getByLabelText('Search filters'), 'last seen{Enter}');
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ id: 'contact.last_seen' }));
    expect(submit).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('picks nothing on Enter in an empty search', async () => {
    const { onPick, submit, user } = await open();
    await user.type(screen.getByLabelText('Search filters'), '{Enter}');
    expect(onPick).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it('counts what the search leaves, and forgets the search when closed', async () => {
    const { user } = await open();
    await user.type(screen.getByLabelText('Search filters'), 'zzz');
    expect(within(screen.getByRole('dialog')).getByText('Contacts · 0')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(screen.getByRole('button', { name: '+ Condition' }));
    expect(screen.getByLabelText('Search filters')).toHaveValue('');
  });
});

describe('activity types in words', () => {
  const types = [...new Set(Object.values(SOURCE_TYPES).flat())];

  it('never offers two types under one label', () => {
    for (const sources of [['generic'], ['generic', 'luma', 'bevy', 'slack']]) {
      const labels = typeOptions(sources).map((o) => o.label);
      expect(labels.filter((label, i) => labels.indexOf(label) !== i)).toEqual([]);
    }
  });

  it.each(types)('has a phrase for %s in the feed and in a rule', (type) => {
    expect(eventVerb(type)).not.toContain('.');
    expect(presentVerb(type)).not.toMatch(/ event$/.test(eventVerb(type)) ? /^has / : / event$/);
  });
});

it('names the filters a rule cannot hold in words', async () => {
  mountAt('/settings?section=routing&rule=new&uncarried=needs-a-reply,contribution-filter');
  expect(
    await screen.findByText(/Not carried into this rule: needs a reply, contributions only\./),
  ).toBeVisible();
});

it('counts the other tabs from Milestones & events', async () => {
  setAuth({ workflows: true });
  mountAt('/activity?view=milestones');
  await waitFor(() =>
    expect(screen.getByRole('button', { name: /^Needs a reply \d/ })).toBeVisible(),
  );
  expect(screen.getByRole('button', { name: /^First contributions \d/ })).toBeVisible();
});
