/**
 * The sinks in Settings → Destinations (ADR 0031): rows in the one
 * destinations list, a `···` menu each, and a detail view per sink.
 *
 * What is worth asserting here is not that the rows render. It is the four
 * things that cost somebody else's database if they are wrong:
 *
 * 1. A sink that has never verified says so, loudly, and cannot be backfilled.
 * 2. Every button that reaches the far side goes through a confirmation first —
 *    nothing leaves this instance on one click.
 * 3. A skipped delivery shows the vendor's own reason, because "the CRM is
 *    stale" is answered by that sentence and by nothing else on the screen.
 * 4. The connection picker offers only reviewed pieces, which is the engine's
 *    refusal made visible as an absence rather than as an error afterwards.
 */
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dayMonthYear } from '../src/lib/language.js';
import { deferredResponse, mountAt } from './render.js';
import { bodyOf, iso, recorded, reset, SEGMENTS, SINKS, server, setAuth } from './server.js';

beforeEach(reset);
beforeEach(() => {
  server.use(http.get('/v1/events', () => HttpResponse.json({ events: [], total: 0, limit: 5 })));
});

/** A reviewed piece connection — the only kind a sink may write through. */
const PIECE = {
  id: 'conn-hubspot',
  kind: 'hubspot',
  connector: 'piece:hubspot',
  name: 'HubSpot',
  status: 'active',
  hasCredentials: true,
  createdAt: new Date().toISOString(),
  identityCount: 0,
};

const openSinks = async () => {
  const view = mountAt('/settings?section=destinations');
  await screen.findByRole('heading', { name: 'Destinations', level: 1 });
  return view;
};

/** A sink's row in the list: the stretched link's own row. */
const rowOf = async (name: string) =>
  (await screen.findByRole('link', { name })).closest('div.relative') as HTMLElement;

const menuOf = async (user: UserEvent, name: string) => {
  await user.click(within(await rowOf(name)).getByRole('button', { name: `Actions for ${name}` }));
  return within(await screen.findByRole('menu'));
};

const addSink = async (
  user: UserEvent,
  family: 'CRM sync' | 'Warehouse sync' | 'Analytics' = 'CRM sync',
) => {
  await user.click(await screen.findByRole('button', { name: 'Add destination' }));
  const name = { 'CRM sync': 'HubSpot', 'Warehouse sync': 'BigQuery', Analytics: 'Amplitude' }[
    family
  ];
  await user.click(await screen.findByRole('button', { name }));
};

describe('Destinations → Sinks', () => {
  /*
   * A write-only connection has no row under Sources, so the sink is
   * where somebody learns which account it writes through and that it stopped.
   */
  it('names the connection a sink writes through, and says when it has stopped', async () => {
    const SNOWFLAKE = {
      ...PIECE,
      id: 'conn-snowflake',
      kind: 'piece:snowflake',
      connector: 'piece:snowflake',
      name: 'Analytics warehouse',
      direction: 'sink',
      status: 'needs_reauth',
    };
    server.use(
      http.get('/v1/connections', () => HttpResponse.json({ connections: [PIECE, SNOWFLAKE] })),
      http.get('/v1/sinks', () =>
        HttpResponse.json({ sinks: [{ ...SINKS[1], connectionId: 'conn-snowflake' }] }),
      ),
    );
    mountAt(`/settings?section=destinations&destination=sink:${SINKS[1]?.id}`);
    const through = await screen.findByRole('link', { name: 'Analytics warehouse' });
    expect(through).toHaveAttribute('href', '/destinations/connections/conn-snowflake');
    expect(screen.getByText(/needs reconnecting/)).toBeVisible();
    expect(screen.getByText(/Reconnect Analytics warehouse/)).toBeVisible();
  });

  it('opens a new sink on a connection somebody has just made', async () => {
    const AMPLITUDE = {
      ...PIECE,
      id: 'conn-amplitude',
      kind: 'amplitude',
      connector: 'amplitude',
      name: 'Amplitude',
      direction: 'sink',
    };
    server.use(
      http.get('/v1/connections', () => HttpResponse.json({ connections: [PIECE, AMPLITUDE] })),
    );
    mountAt('/settings?section=destinations&destination=add:conn-amplitude');
    expect(await screen.findByRole('combobox', { name: 'Write to' })).toHaveValue('amplitude');
    expect(screen.getByRole('combobox', { name: 'Through' })).toHaveValue('conn-amplitude');
  });

  it('withholds sink audience controls from workspace members', async () => {
    setAuth({ role: 'member' });
    mountAt(`/settings?section=destinations&destination=sink:${SINKS[1]?.id}`);
    await screen.findByRole('heading', { name: 'Everybody → Snowflake' });
    expect(screen.getByText(/the whole community/)).toBeVisible();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });

  it('explains what archiving keeps and archives only the confirmed sink', async () => {
    const { user } = await openSinks();
    const name = 'Champions → HubSpot';
    const archive = async () => {
      const menu = await menuOf(user, name);
      await user.click(menu.getByRole('menuitem', { name: 'Archive' }));
      return screen.findByRole('dialog', { name: `Archive ${name}?` });
    };
    const requests = () => recorded.filter((r) => r.path.endsWith('/delete'));
    const dialog = await archive();
    expect(dialog).toHaveAccessibleDescription(
      /HubSpot.*stops syncing permanently.*Existing HubSpot records stay\. Erasure requests are still sent\./,
    );
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(requests()).toHaveLength(0);
    await user.click(within(await archive()).getByRole('button', { name: 'Archive' }));
    await waitFor(() => expect(requests().map((r) => r.path)).toEqual(['/v1/sinks/sink-1/delete']));
  });

  it('opens the selected archived sink’s history in Outbox', async () => {
    server.use(
      http.get('/v1/sinks', ({ request }) => {
        expect(new URL(request.url).searchParams.get('include_archived')).toBe('true');
        return HttpResponse.json({ sinks: [{ ...SINKS[1], enabled: false, archivedAt: iso(1) }] });
      }),
    );
    const { user } = await openSinks();
    await user.click(await screen.findByText('Archived · 1'));
    const row = await rowOf('Everybody → Snowflake');
    expect(row.closest('details')).not.toBeNull();
    expect(within(row).getByText('Archived')).toBeVisible();
    const menu = await menuOf(user, 'Everybody → Snowflake');
    expect(menu.queryByRole('menuitem', { name: 'Archive' })).toBeNull();
    expect(menu.queryByRole('menuitem', { name: 'Switch on' })).toBeNull();
    await user.click(menu.getByRole('menuitem', { name: 'View history' }));
    expect(await screen.findByLabelText('Destination')).toHaveValue('sink-2');
  });

  it('keeps the archived sink setup read-only', async () => {
    server.use(
      http.get('/v1/sinks', () =>
        HttpResponse.json({ sinks: [{ ...SINKS[1], enabled: false, archivedAt: iso(1) }] }),
      ),
    );
    mountAt('/settings?section=destinations&destination=sink:sink-2');
    await screen.findByText(/Delivery history is retained and erasures are still owed/);
    expect(screen.queryByRole('button', { name: 'Save changes' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Verify' })).toBeNull();
  });

  it.each(['snowflake', 'snowflake-organisations'])(
    'describes %s verification as a read-only check',
    async (mapping) => {
      server.use(
        http.get('/v1/sinks', () =>
          HttpResponse.json({
            sinks: [
              {
                ...SINKS[1],
                mapping,
                subject: mapping === 'snowflake' ? 'member' : 'organisation',
              },
            ],
          }),
        ),
      );
      const { user } = await openSinks();
      await user.click(
        (await menuOf(user, 'Everybody → Snowflake')).getByRole('menuitem', { name: 'Verify' }),
      );
      const dialog = within(await screen.findByRole('dialog', { name: /^Verify / }));
      expect(dialog.getByText(/read access without changing the table/)).toBeVisible();
      expect(dialog.queryByText(/creates that property/)).toBeNull();
    },
  );

  it.each(['salesforce', 'salesforce-accounts'])(
    'describes %s verification without promising schema creation',
    async (mapping) => {
      server.use(
        http.get('/v1/sinks', () =>
          HttpResponse.json({
            sinks: [
              {
                ...SINKS[1],
                mapping,
                subject: mapping === 'salesforce' ? 'member' : 'organisation',
              },
            ],
          }),
        ),
      );
      const { user } = await openSinks();
      await user.click(
        (await menuOf(user, 'Everybody → Snowflake')).getByRole('menuitem', { name: 'Verify' }),
      );
      const dialog = within(await screen.findByRole('dialog', { name: /^Verify / }));
      expect(dialog.getByText(/every mapped field without changing Salesforce/)).toBeVisible();
      expect(dialog.queryByText(/creates that property/)).toBeNull();
    },
  );

  it('says which sink has never verified, and why that matters', async () => {
    await openSinks();
    expect(await screen.findByText('Everybody → Snowflake')).toBeVisible();
    expect(await screen.findAllByText('Not verified')).toHaveLength(1);
    // And the failure the far side reported is on the screen rather than behind
    // a click: it is the whole answer to "why is the warehouse empty?".
    expect(screen.getByText('table OCMGR.MEMBERS does not exist')).toBeVisible();
  });

  it('lists every sink, walking the cursor past the first page', async () => {
    // Every page is needed to see and switch off sinks beyond the first page.
    server.use(
      http.get('/v1/sinks', ({ request }) => {
        const search = new URL(request.url).searchParams;
        recorded.push({ method: 'GET', path: '/v1/sinks', search });
        const first = SINKS[0] as (typeof SINKS)[number];
        return search.get('cursor') === null
          ? HttpResponse.json({ sinks: [first], nextCursor: 'page-2' })
          : HttpResponse.json({
              sinks: [{ ...first, id: 'sink-201', name: 'Past the first page' }],
            });
      }),
    );
    await openSinks();
    expect(await screen.findByText('Past the first page')).toBeVisible();
    expect(screen.getByText('Champions → HubSpot')).toBeVisible();
    expect(
      recorded
        .filter((r) => r.method === 'GET' && r.path === '/v1/sinks')
        .map((r) => r.search.get('cursor')),
    ).toEqual([null, 'page-2']);
  });

  it('asks for every sink the route will hand out, not half of them', async () => {
    // 200 is the route's page ceiling; asking for 100 would double the reads.
    await openSinks();
    await screen.findByText('Everybody → Snowflake');
    const reads = recorded.filter((r) => r.method === 'GET' && r.path === '/v1/sinks');
    expect(reads.map((r) => r.search.get('limit'))).toContain('200');
  });

  it('shows a skipped delivery with the vendor’s own reason', async () => {
    await openSinks();
    expect(await screen.findByText('1 skipped')).toBeVisible();
    expect(screen.getByText('property ocmgr_member_id does not exist')).toBeVisible();
  });

  it.each([
    ['hubspot', 'crm', 'member', true, 'Active'],
    ['hubspot-companies', 'crm', 'organisation', false, 'Off'],
    ['snowflake', 'warehouse', 'member', true, 'Active'],
    ['amplitude', 'analytics', 'activity', true, 'Active'],
  ] as const)(
    'keeps an old skip in %s history without calling the sink failing',
    async (mapping, kind, subject, enabled, status) => {
      const sentAt = iso(1);
      const sink = {
        ...SINKS[0],
        mapping,
        kind,
        subject,
        enabled,
        deliveryStats: {
          windowDays: 7,
          lastDeliveredAt: sentAt,
          counts: { delivered: 1, failed: 0, skipped: 1, held: 0 },
          days: [],
          byReason: [],
        },
      };
      const old = {
        id: 'old-skip',
        status: 'skipped',
        createdAt: iso(4),
        updatedAt: iso(3),
        lastError: 'earlier refusal',
      };
      const sent = { id: 'retry', status: 'sent', createdAt: iso(5), sentAt, updatedAt: sentAt };
      const reads: URLSearchParams[] = [];
      server.use(
        http.get('/v1/sinks', () => HttpResponse.json({ sinks: [sink] })),
        http.get('/v1/sink-deliveries', ({ request }) => {
          const query = new URL(request.url).searchParams;
          const state = query.get('status');
          if (state === 'skipped') reads.push(query);
          const deliveries =
            state === 'skipped'
              ? query.has('since')
                ? []
                : [old]
              : state === 'sent'
                ? [sent]
                : [];
          return HttpResponse.json({ deliveries, total: deliveries.length });
        }),
      );
      const { user } = mountAt('/settings?section=destinations&destination=sink:sink-1');
      await waitFor(() => expect(reads.some((q) => q.get('since') === sentAt)).toBe(true));
      await screen.findByText(status);
      expect(screen.getByText(status)).toBeVisible();
      expect(screen.getByText(`Last wrote on ${dayMonthYear(sentAt)}`)).toBeVisible();
      expect(screen.queryByText(/Refused:/)).toBeNull();
      expect(screen.queryByText('Failing')).toBeNull();
      expect(screen.queryByText('earlier refusal')).toBeNull();
      await user.click(screen.getByRole('link', { name: /View in Outbox/ }));
      await user.click(await screen.findByRole('link', { name: /Skipped deliveries/ }));
      const history = await screen.findByRole('region', { name: 'Skipped deliveries' });
      expect(within(history).getByText('earlier refusal')).toBeVisible();
      expect(within(history).getByText('old-skip')).toBeVisible();
    },
  );

  // Query by state so queued backfill rows cannot hide successful writes or
  // cap the skipped count at the delivery page size.
  it('counts skips and finds the last write past a page of queued rows', async () => {
    const sentAt = iso(3);
    server.use(
      http.get('/v1/sink-deliveries', ({ request }) => {
        const query = new URL(request.url).searchParams;
        const status = query.get('status');
        const row = (s: string) => ({
          id: `d-${s}`,
          sinkId: query.get('sink_id'),
          memberId: 'mem-1',
          action: 'upsert',
          status: s,
          attempts: 1,
          createdAt: iso(5),
          updatedAt: s === 'skipped' ? iso(0) : sentAt,
          ...(s === 'sent' ? { sentAt } : {}),
          ...(s === 'skipped' ? { lastError: 'quota exceeded' } : {}),
        });
        if (status === 'sent') return HttpResponse.json({ deliveries: [row('sent')], total: 900 });
        if (status === 'skipped')
          return HttpResponse.json({ deliveries: [row('skipped')], total: 300 });
        return HttpResponse.json({ deliveries: [row('pending')], total: 1700 });
      }),
    );
    await openSinks();
    expect((await screen.findAllByText('300 skipped')).length).toBeGreaterThan(0);
    expect(screen.queryByText(/nothing written yet/i)).toBeNull();
    expect(
      screen.getAllByText(new RegExp(`Last wrote on ${dayMonthYear(sentAt)}`)).length,
    ).toBeGreaterThan(0);
  });

  it('will not backfill a sink that has never verified', async () => {
    const { user } = await openSinks();
    expect(
      (await menuOf(user, 'Champions → HubSpot')).getByRole('menuitem', { name: 'Backfill' }),
    ).toBeEnabled();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(
      (await menuOf(user, 'Everybody → Snowflake')).getByRole('menuitem', { name: 'Backfill' }),
    ).toHaveAttribute('aria-disabled', 'true');
  });

  it('asks before anything reaches the far side, and sends nothing if you cancel', async () => {
    const { user } = await openSinks();
    await user.click(
      (await menuOf(user, 'Champions → HubSpot')).getByRole('menuitem', { name: 'Verify' }),
    );
    const dialog = within(await screen.findByRole('dialog', { name: /^Verify / }));
    expect(dialog.getByText(/change to the schema of your own/)).toBeVisible();
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(recorded.some((r) => r.path.endsWith('/verify'))).toBe(false);

    await user.click(
      (await menuOf(user, 'Champions → HubSpot')).getByRole('menuitem', { name: 'Verify' }),
    );
    await user.click(
      within(await screen.findByRole('dialog', { name: /^Verify / })).getByRole('button', {
        name: 'Verify',
      }),
    );
    await waitFor(() =>
      expect(recorded.some((r) => r.path === '/v1/sinks/sink-1/verify')).toBe(true),
    );
  });

  it('names what a backfill puts in the CRM before it starts one', async () => {
    const { user } = await openSinks();
    await user.click(
      (await menuOf(user, 'Champions → HubSpot')).getByRole('menuitem', { name: 'Backfill' }),
    );
    const dialog = within(await screen.findByRole('dialog', { name: /^Backfill / }));
    // The segment, not the whole community — a sink pointed at everybody is the
    // sentence somebody has to read before they press this.
    expect(dialog.getByText(/in this sink’s segment/)).toBeVisible();
    await dialog.findByText(/This will send 12 people\./);
    expect(
      recorded
        .filter((r) => r.path === '/v1/sinks/sink-1/backfill')
        .every((r) => bodyOf(r).preview === true),
    ).toBe(true);
    await user.click(dialog.getByRole('button', { name: 'Start the backfill' }));
    await waitFor(() =>
      expect(
        recorded.some(
          (r) =>
            r.path === '/v1/sinks/sink-1/backfill' && bodyOf(r).scope_version === 'a'.repeat(64),
        ),
      ).toBe(true),
    );
  });

  it('offers Amplitude and makes email privacy and paid groups explicit', async () => {
    server.use(
      http.get('/v1/connections', () =>
        HttpResponse.json({
          connections: [
            {
              ...PIECE,
              id: 'amplitude-1',
              kind: 'generic',
              connector: 'amplitude',
              name: 'Amplitude project',
            },
          ],
        }),
      ),
      http.get('/v1/connections/amplitude-1', () =>
        HttpResponse.json({
          ...PIECE,
          id: 'amplitude-1',
          connector: 'amplitude',
          config: { region: 'eu' },
        }),
      ),
      http.get('/v1/settings', () =>
        HttpResponse.json({
          eventsIncludePersonalData: false,
          teamDomains: [],
          replySlaHours: 4,
          teamTag: 'team',
        }),
      ),
    );
    const { user } = await openSinks();
    await addSink(user, 'Analytics');
    await screen.findByText(/Amplitude will receive each member’s verified email/);
    expect(screen.getByText(/Erasures for email and custom-field keys/)).toHaveTextContent(
      'wait for an admin',
    );
    expect(screen.getByLabelText('Include activity titles')).toBeDisabled();
    expect(screen.getByLabelText('Event format')).toHaveValue('descriptive');
    expect(screen.getByText('Community: Message Sent')).toBeVisible();
    expect(screen.getByText('Community Source')).toBeVisible();
    expect(screen.getByLabelText(/Send organization groups/)).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Create it' })).toBeDisabled();
    await user.selectOptions(
      screen.getByRole('combobox', { name: 'Amplitude user key' }),
      'member_id',
    );
    expect(screen.queryByText(/Amplitude will receive each member’s verified email/)).toBeNull();
  });

  it.each([
    ['segment', 'Segment', 'segment'],
    ['mixpanel', 'Mixpanel', 'mixpanel'],
    ['posthog', 'PostHog', 'posthog-analytics'],
  ])(
    'offers %s with the correct write-only connection and erasure scope',
    async (mapping, label, kind) => {
      server.use(
        http.get('/v1/connections', () =>
          HttpResponse.json({
            connections: [
              { ...PIECE, id: 'analytics-1', connector: kind, name: `${label} project` },
            ],
          }),
        ),
        http.get('/v1/connections/analytics-1', () =>
          HttpResponse.json({
            ...PIECE,
            id: 'analytics-1',
            connector: kind,
            config: { region: 'eu', ...(mapping === 'posthog' ? { projectId: '123' } : {}) },
          }),
        ),
      );
      const { user } = await openSinks();
      await addSink(user, 'Analytics');
      await user.selectOptions(screen.getByLabelText('Write to'), mapping);
      await user.selectOptions(await screen.findByLabelText('Through'), 'analytics-1');
      await screen.findByText(new RegExp(`asks ${label} to delete everything`));
      expect(screen.getByText(/Erasures for email and custom-field keys/)).toHaveTextContent(
        `wait for an admin. Confirming asks ${label} to delete everything it holds for this user ID, including your own product data that Datum never sent.`,
      );
      expect(screen.getByLabelText(/Send organization groups/)).not.toBeChecked();
      const region = screen.getByLabelText(`${label} region`);
      if (mapping === 'mixpanel')
        expect(within(region).getByRole('option', { name: 'India' })).toBeInTheDocument();
      if (mapping === 'posthog') {
        await user.selectOptions(region, 'custom');
        expect(screen.getByLabelText('PostHog host')).toBeVisible();
        expect(screen.getByLabelText('PostHog project ID')).toBeVisible();
      }
      await user.selectOptions(screen.getByLabelText(`${label} user key`), 'custom');
      expect(screen.getByText(new RegExp(`asks ${label} to delete everything`))).toBeVisible();
      await user.selectOptions(screen.getByLabelText(`${label} user key`), 'member_id');
      expect(screen.queryByText(new RegExp(`asks ${label} to delete everything`))).toBeNull();
      expect(screen.getByText('Member ID erasures run automatically.')).toBeVisible();
    },
  );

  it.each([
    'amplitude',
    'mixpanel',
    'posthog',
    'segment',
    'bigquery-activities',
    'postgres-activities',
    'snowflake-activities',
    's3-activities',
  ])('shows and retains the saved segment when renaming %s', async (mapping) => {
    const warehouse = mapping.endsWith('-activities');
    const service = mapping.replace(/-activities$/, '');
    const connector =
      warehouse && service !== 'bigquery'
        ? `piece:${service}`
        : service === 'posthog'
          ? 'posthog-analytics'
          : service;
    const connection = {
      ...PIECE,
      id: 'activity-source',
      name: service,
      kind: connector,
      connector,
      config: { region: 'us' },
    };
    const sink = {
      ...SINKS[0],
      id: 'sink-1',
      name: 'Activity test',
      mapping,
      subject: 'activity',
      kind: warehouse ? 'warehouse' : 'analytics',
      connectionId: connection.id,
      topics: ['activity.created'],
      config: warehouse ? { include_titles: false } : { user_key: 'member_id' },
      filter: { segmentId: 'seg-1' },
    };
    server.use(
      http.get('/v1/sinks', () => HttpResponse.json({ sinks: [sink] })),
      http.get('/v1/connections', () => HttpResponse.json({ connections: [connection] })),
      http.get('/v1/connections/activity-source', () => HttpResponse.json(connection)),
    );
    const { user } = mountAt('/settings?section=destinations&destination=sink:sink-1');
    const about = await screen.findByLabelText('About');
    await waitFor(() => expect(about).toHaveDisplayValue('Champions'));
    const workflow = screen.getByRole('checkbox', { name: /Send workflow runs and outreach/ });
    expect(workflow).not.toBeChecked();
    expect(screen.getByText(/runs from the last 14 days/)).toBeVisible();
    await user.click(workflow);
    if (!warehouse) {
      const format = screen.getByLabelText('Event format');
      expect(format).toHaveValue('classic');
      await user.selectOptions(format, 'descriptive');
      expect(screen.getByText(/Update saved charts/)).toBeVisible();
      await user.selectOptions(format, 'classic');
      expect(screen.queryByText(/Update saved charts/)).toBeNull();
      expect(screen.queryByText(/already joined a test/)).toBeNull();
      await user.click(screen.getByLabelText('Send Outcomes test groups and results'));
      expect(screen.getByText(/already joined a test/)).toHaveTextContent(/selects an audience/);
    } else expect(screen.queryByLabelText('Event format')).toBeNull();
    await user.type(screen.getByLabelText('Call it'), ' renamed');
    const save = screen.getByRole('button', { name: 'Save' });
    await waitFor(() => expect(save).toBeEnabled());
    await user.click(save);
    await waitFor(() =>
      expect(recorded.some((r) => r.method === 'PATCH' && r.path === '/v1/sinks/sink-1')).toBe(
        true,
      ),
    );
    const patch = bodyOf(
      recorded.find((r) => r.method === 'PATCH' && r.path === '/v1/sinks/sink-1'),
    );
    // Leaving the audience out keeps the current segment on the server.
    expect(patch).not.toHaveProperty('filter');
    expect(patch.config).toMatchObject({ workflow_events: true });
  });

  it.each(['bigquery', 'snowflake', 'postgres', 's3'])(
    'previews the two keys in %s settings without sending a test record',
    async (mapping) => {
      const sink = {
        ...SINKS[0],
        id: 'sink-1',
        name: 'Community members',
        mapping,
        kind: 'warehouse',
        subject: 'member',
        topics: ['member.merged', 'member.updated', 'member.split'],
        config: {},
      };
      server.use(http.get('/v1/sinks', () => HttpResponse.json({ sinks: [sink] })));
      const { user } = mountAt('/settings?section=destinations&destination=sink:sink-1');
      await screen.findByRole('heading', { level: 2, name: 'Community members' });
      const fields = within(screen.getByRole('region', { name: 'Edit sink' }));
      expect(fields.getByLabelText('Through')).toBeDisabled();
      expect(fields.getByLabelText('Write to')).toBeDisabled();
      const events = within(screen.getByRole('region', { name: 'Events' }));
      expect(events.getByLabelText('a merge')).toBeChecked();
      expect(screen.queryByText('Send workflow runs and outreach')).toBeNull();
      const section = within(screen.getByRole('region', { name: 'Member merges' }));
      const marker = section.getByRole('checkbox', { name: 'Mark merged member IDs' });
      expect(marker).not.toBeChecked();
      expect(section.queryByRole('table')).toBeNull();
      await user.click(marker);
      const example = within(
        section.getByRole('table', { name: 'Example member rows after a merge' }),
      );
      expect(
        example.getByRole('columnheader', { name: mapping === 'snowflake' ? 'MERGED' : 'merged' }),
      ).toBeVisible();
      expect(example.getByRole('row', { name: /Current profile .* Mia Chen false/ })).toBeVisible();
      expect(example.getByRole('row', { name: /Old ID .* NULL true/ })).toBeVisible();
      if (mapping === 's3') {
        expect(section.getByText('delivery_sequence')).toBeVisible();
        expect(section.queryByText(/nullable Boolean/)).toBeNull();
      } else {
        expect(section.getByRole('heading', { name: 'Before you save' })).toBeVisible();
        if (mapping === 'bigquery') expect(section.getByText('BOOL')).toBeVisible();
      }
      expect(section.getByText(/Then run Backfill/)).toBeVisible();
      expect(recorded.filter((r) => r.method !== 'GET' && r.path.startsWith('/v1/sinks'))).toEqual(
        [],
      );
      await user.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() =>
        expect(
          bodyOf(recorded.find((r) => r.method === 'PATCH' && r.path === '/v1/sinks/sink-1'))
            .config,
        ).toEqual({ mark_merges: true }),
      );
    },
  );

  it('keeps Verify in reach after saving and waits for an enabled, verified sink to backfill', async () => {
    let saved = false;
    const sink = {
      ...SINKS[0],
      id: 'sink-1',
      name: 'BigQuery members',
      mapping: 'bigquery',
      kind: 'warehouse',
      subject: 'member',
      enabled: false,
    };
    server.use(
      http.get('/v1/sinks', () =>
        HttpResponse.json({
          sinks: [{ ...sink, config: { mark_merges: saved }, verifiedAt: saved ? null : iso(1) }],
        }),
      ),
      http.patch('/v1/sinks/sink-1', async ({ request }) => {
        const body = (await request.json()) as { config: { mark_merges: boolean } };
        saved = body.config.mark_merges;
        return HttpResponse.json({ ...sink, config: body.config, verifiedAt: null });
      }),
    );
    const { user } = mountAt('/settings?section=destinations&destination=sink:sink-1');
    const marker = await screen.findByLabelText('Mark merged member IDs');
    expect(screen.getByRole('button', { name: 'Backfill' })).toBeDisabled();
    await user.click(marker);
    expect(screen.getByText(/verify the sink and switch it on/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Not verified')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Verify' })).toBeEnabled();
    const switchOn = screen.getByRole('button', { name: 'Switch on' });
    expect(switchOn).toBeDisabled();
    // Why it is off is reachable without a mouse, with the guide.
    fireEvent.keyDown(switchOn.closest('[aria-disabled="true"]') as HTMLElement, { key: 'Enter' });
    const reason = within(await screen.findByRole('dialog', { name: 'Switch on' }));
    expect(reason.getByText('Verify it first')).toBeVisible();
    expect(reason.getByRole('link')).toHaveAttribute('href', expect.stringContaining('switching'));
    expect(screen.getByRole('button', { name: 'Backfill' })).toBeDisabled();
    expect(screen.queryByText('Before you save')).toBeNull();
    expect(recorded.some((r) => r.path.endsWith('/verify') || r.path.endsWith('/backfill'))).toBe(
      false,
    );
  });

  it('opens a marked warehouse sink and saves a change to its merge setting', async () => {
    const sink = {
      ...SINKS[0],
      id: 'sink-1',
      mapping: 'bigquery',
      kind: 'warehouse',
      subject: 'member',
      topics: ['member.merged', 'member.updated'],
      config: { mark_merges: true },
    };
    server.use(http.get('/v1/sinks', () => HttpResponse.json({ sinks: [sink] })));
    const { user } = mountAt('/settings?section=destinations&destination=sink:sink-1');
    const checkbox = await screen.findByLabelText('Mark merged member IDs');
    expect(checkbox).toBeChecked();
    await user.click(screen.getByRole('button', { name: 'Verify' }));
    const verify = within(await screen.findByRole('dialog', { name: /^Verify / }));
    expect(verify.getByText(/Existing tables stay unchanged/)).toBeVisible();
    await user.click(verify.getByRole('button', { name: 'Cancel' }));
    await user.click(screen.getByRole('button', { name: 'Backfill' }));
    const preview = within(await screen.findByRole('dialog', { name: /^Backfill / }));
    expect(await preview.findByText(/12 member rows, including old IDs/)).toBeVisible();
    await user.click(preview.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByText(/Existing tables need a nullable Boolean/)).toBeVisible();
    await user.click(screen.getByLabelText('a merge'));
    expect(screen.getByText(/Select “a merge” above/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    await user.click(checkbox);
    expect(screen.getByText(/Saving pauses regular writes/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(
        bodyOf(recorded.find((r) => r.method === 'PATCH' && r.path === '/v1/sinks/sink-1')).config,
      ).toEqual({ mark_merges: false }),
    );
  });

  it('requires a fresh opt-in when choosing a different warehouse', async () => {
    const { user } = await openSinks();
    await addSink(user, 'Warehouse sync');
    const mapping = await screen.findByLabelText('Write to');
    await user.selectOptions(mapping, 'bigquery');
    await user.click(screen.getByLabelText('Mark merged member IDs'));
    await user.selectOptions(mapping, 's3');
    expect(screen.getByLabelText('Mark merged member IDs')).not.toBeChecked();
    expect(screen.getByText('delivery_sequence')).toBeVisible();
    await user.selectOptions(mapping, 'bigquery-activities');
    expect(screen.queryByLabelText('Mark merged member IDs')).not.toBeInTheDocument();
  });

  it('retains a chosen audience across member and activity mappings and clears it for organizations', async () => {
    const { user } = await openSinks();
    await addSink(user, 'Warehouse sync');
    const mapping = await screen.findByLabelText('Write to');
    const about = screen.getByLabelText('About');
    await user.selectOptions(mapping, 'google-sheets');
    expect(screen.getByText(/Use a separate tab for sorting/)).toBeVisible();
    await user.selectOptions(
      about,
      await within(about).findByRole('option', { name: 'Champions' }),
    );
    await user.selectOptions(mapping, 'bigquery-activities');
    expect(about).toHaveDisplayValue('Champions');
    await user.selectOptions(mapping, 'bigquery-organisations');
    expect(about).toHaveDisplayValue('every organization');
    expect(within(about).queryByRole('option', { name: 'Champions' })).toBeNull();
  });

  it('renames a sync without overwriting a refreshed audience or topic list', async () => {
    let sink = { ...SINKS[0], filter: { segmentId: 'seg-1' } as { segmentId?: string } };
    server.use(http.get('/v1/sinks', () => HttpResponse.json({ sinks: [sink] })));
    const { user, queryClient } = mountAt('/settings?section=destinations&destination=sink:sink-1');
    const about = await screen.findByLabelText('About');
    await waitFor(() => expect(about).toHaveDisplayValue('Champions'));
    fireEvent.change(screen.getByLabelText('Call it'), { target: { value: 'Customers' } });
    sink = { ...sink, filter: {}, topics: ['member.updated'] };
    await act(() => queryClient.refetchQueries({ queryKey: ['sinks'] }));
    await waitFor(() => expect(about).toHaveValue(''));
    expect(screen.getByLabelText('a merge')).not.toBeChecked();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(bodyOf(recorded.find((r) => r.method === 'PATCH'))).toEqual({
        name: 'Customers',
        expected: { name: SINKS[0]?.name },
      }),
    );
  });

  it('resets only conflicting edits and keeps unrelated topic changes', async () => {
    let name = 'Original';
    server.use(http.get('/v1/sinks', () => HttpResponse.json({ sinks: [{ ...SINKS[0], name }] })));
    const { user, queryClient } = mountAt('/settings?section=destinations&destination=sink:sink-1');
    const input = await screen.findByLabelText('Call it');
    fireEvent.change(input, { target: { value: 'My edit' } });
    await user.click(screen.getByLabelText('a merge'));
    name = 'Updated elsewhere';
    await act(() => queryClient.refetchQueries({ queryKey: ['sinks'] }));
    const reset = await screen.findByRole('button', { name: 'Reset conflicting edits' });
    expect(input).toHaveValue('My edit');
    const save = screen.getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    await user.click(reset);
    expect(input).toHaveValue(name);
    expect(screen.getByLabelText('a merge')).not.toBeChecked();
    await user.click(save);
    await waitFor(() =>
      expect(bodyOf(recorded.find((r) => r.method === 'PATCH'))).toEqual({
        topics: SINKS[0]?.topics.filter((t) => t !== 'member.merged'),
        expected: { topics: SINKS[0]?.topics },
      }),
    );
  });

  it('follows a refreshed warehouse merge setting without sending it on rename', async () => {
    let mark = false;
    server.use(
      http.get('/v1/sinks', () =>
        HttpResponse.json({
          sinks: [
            {
              ...SINKS[1],
              topics: ['member.updated', 'member.merged'],
              config: { mark_merges: mark },
            },
          ],
        }),
      ),
    );
    const { user, queryClient } = mountAt('/settings?section=destinations&destination=sink:sink-2');
    const marker = await screen.findByLabelText('Mark merged member IDs');
    fireEvent.change(screen.getByLabelText('Call it'), { target: { value: 'Warehouse' } });
    mark = true;
    await act(() => queryClient.refetchQueries({ queryKey: ['sinks'] }));
    await waitFor(() => expect(marker).toBeChecked());
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(bodyOf(recorded.find((r) => r.method === 'PATCH'))).toEqual({
        name: 'Warehouse',
        expected: { name: SINKS[1]?.name },
      }),
    );
  });

  it('merges an analytics edit with refreshed settings and locks identity fields during save', async () => {
    const connection = {
      ...PIECE,
      kind: 'amplitude',
      connector: 'amplitude',
      config: { region: 'us' },
    };
    let config = { user_key: 'custom_field:previous', event_format: 'classic' };
    const pending = deferredResponse();
    let write: unknown;
    server.use(
      http.get('/v1/connections', () => HttpResponse.json({ connections: [connection] })),
      http.get('/v1/connections/:id', () => HttpResponse.json(connection)),
      http.get('/v1/sinks', () =>
        HttpResponse.json({
          sinks: [
            {
              ...SINKS[0],
              kind: 'analytics',
              mapping: 'amplitude',
              subject: 'activity',
              topics: ['activity.created'],
              config,
            },
          ],
        }),
      ),
      http.patch('/v1/sinks/:id', async ({ request }) => {
        write = await request.json();
        await pending.promise;
        return HttpResponse.json({ id: 'sink-1' });
      }),
    );
    const { user, queryClient } = mountAt('/settings?section=destinations&destination=sink:sink-1');
    const missing = await screen.findByLabelText('Missing user ID');
    await user.selectOptions(missing, 'member_id');
    config = { user_key: 'custom_field:current', event_format: 'descriptive' };
    await act(() => queryClient.refetchQueries({ queryKey: ['sinks'] }));
    await screen.findByDisplayValue('current');
    expect(screen.getByLabelText('Event format')).toHaveValue('descriptive');
    try {
      await user.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() =>
        expect(write).toMatchObject({ config: { ...config, missing_key: 'member_id' } }),
      );
      expect(missing).toBeDisabled();
      expect(screen.getByLabelText('Custom field key')).toBeDisabled();
      expect(screen.getByLabelText('Amplitude user key')).toBeDisabled();
    } finally {
      pending.resolve();
    }
    await screen.findByText('Saved.');
  });

  it('can retry a save after a hidden PostHog host was cleared with the region', async () => {
    let config: Record<string, string> = {
      region: 'custom',
      host: 'https://old.example',
      projectId: '1',
    };
    const connection = () => ({
      ...PIECE,
      kind: 'posthog-analytics',
      connector: 'posthog-analytics',
      config,
    });
    let fail = true;
    server.use(
      http.get('/v1/connections', () => HttpResponse.json({ connections: [connection()] })),
      http.get('/v1/connections/:id', () => HttpResponse.json(connection())),
      http.patch('/v1/connections/:id', async ({ request }) => {
        expect(await request.json()).toEqual({
          config: { region: 'eu', host: null },
          expected: { config: { region: 'custom', host: 'https://old.example' } },
        });
        config = { region: 'eu', projectId: '1' };
        return HttpResponse.json(connection());
      }),
      http.get('/v1/sinks', () =>
        HttpResponse.json({
          sinks: [
            {
              ...SINKS[0],
              kind: 'analytics',
              mapping: 'posthog',
              subject: 'activity',
              topics: ['activity.created'],
              config: { user_key: 'member_id' },
            },
          ],
        }),
      ),
      http.patch('/v1/sinks/:id', () =>
        fail
          ? HttpResponse.json(
              { error: { code: 'INTERNAL', message: 'Try again' } },
              { status: 500 },
            )
          : HttpResponse.json({ id: 'sink-1' }),
      ),
    );
    const { user } = mountAt('/settings?section=destinations&destination=sink:sink-1');
    const host = await screen.findByLabelText('PostHog host');
    await waitFor(() => expect(host).toBeEnabled());
    fireEvent.change(host, { target: { value: 'https://draft.example' } });
    const region = screen.getByLabelText('PostHog region');
    await user.selectOptions(region, 'eu');
    fireEvent.change(screen.getByLabelText('Call it'), { target: { value: 'Product' } });
    const save = screen.getByRole('button', { name: 'Save' });
    await user.click(save);
    await screen.findAllByText('Try again');
    await waitFor(() => expect(region).toBeEnabled());
    expect(screen.queryByText(/changed elsewhere/)).toBeNull();
    expect(save).toBeEnabled();
    fail = false;
    await user.click(save);
    await screen.findByText('Saved.');
  });

  it('requires an available audience and connection when creating a sync', async () => {
    let available = true;
    const other = { ...PIECE, id: 'other', name: 'Other project' };
    server.use(
      http.get('/v1/connections', () =>
        HttpResponse.json({ connections: available ? [PIECE, other] : [other] }),
      ),
      http.get('/v1/segments', () => HttpResponse.json({ segments: available ? SEGMENTS : [] })),
    );
    const { user, queryClient } = await openSinks();
    await addSink(user);
    await user.type(await screen.findByLabelText('Call it'), 'Sync');
    await user.selectOptions(screen.getByLabelText('Through'), PIECE.id);
    const about = screen.getByLabelText('About');
    await user.selectOptions(
      about,
      await within(about).findByRole('option', { name: 'Champions' }),
    );
    const create = screen.getByRole('button', { name: 'Create it' });
    expect(create).toBeEnabled();
    available = false;
    await act(() => queryClient.refetchQueries({ queryKey: ['segments'] }));
    await waitFor(() => expect(create).toBeDisabled());
    await user.selectOptions(about, '');
    expect(create).toBeEnabled();
    await act(() => queryClient.refetchQueries({ queryKey: ['connections'] }));
    await waitFor(() => expect(create).toBeDisabled());
    await user.selectOptions(screen.getByLabelText('Through'), other.id);
    expect(create).toBeEnabled();
  });

  it('asks about real changes but leaves a new sync after name and topic edits are undone', async () => {
    const { user } = await openSinks();
    await addSink(user);
    const input = await screen.findByLabelText('Call it');
    await user.type(input, 'Draft');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(await screen.findByRole('button', { name: 'Stay here' }));
    await user.clear(input);
    const topic = screen.getByLabelText('somebody new');
    await user.click(topic);
    await user.click(topic);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(input).not.toBeInTheDocument());
    expect(screen.queryByText('Unsaved changes')).toBeNull();
  });

  it('keeps an unavailable segment visible instead of displaying the whole community', async () => {
    server.use(http.get('/v1/segments', () => HttpResponse.json({ segments: [] })));
    const { user } = mountAt('/settings?section=destinations&destination=sink:sink-1');
    const about = await screen.findByLabelText('About');
    await waitFor(() => expect(about).toHaveDisplayValue('Saved segment unavailable'));
    expect(about).toHaveValue('seg-1');
    await user.type(screen.getByLabelText('Call it'), ' renamed');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(recorded.some((r) => r.method === 'PATCH' && r.path === '/v1/sinks/sink-1')).toBe(
        true,
      ),
    );
    expect(
      bodyOf(recorded.find((r) => r.method === 'PATCH' && r.path === '/v1/sinks/sink-1')),
    ).not.toHaveProperty('filter');
  });

  it('keeps analytics connection edits with their selected project across late responses', async () => {
    const connections = ['first', 'slow', 'last'].map((id) => ({
      ...PIECE,
      id,
      name: id,
      connector: 'posthog-analytics',
    }));
    let release = () => {};
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const requests: string[] = [];
    server.use(
      http.get('/v1/connections', () => HttpResponse.json({ connections })),
      http.get('/v1/connections/:id', async ({ params }) => {
        const id = String(params.id);
        requests.push(id);
        if (id === 'slow') await waiting;
        return HttpResponse.json({ id, config: { region: 'eu', projectId: id } });
      }),
    );
    const { user } = await openSinks();
    await addSink(user, 'Analytics');
    await user.selectOptions(screen.getByLabelText('Write to'), 'posthog');
    await user.type(screen.getByLabelText('Call it'), 'Product analytics');
    await user.selectOptions(screen.getByLabelText('PostHog user key'), 'member_id');
    const through = screen.getByLabelText('Through');
    const region = screen.getByLabelText('PostHog region');
    const project = screen.getByLabelText('PostHog project ID');
    await user.selectOptions(through, 'first');
    await waitFor(() => expect(project).toHaveValue('first'));
    await user.selectOptions(region, 'custom');
    await user.type(screen.getByLabelText('PostHog host'), 'https://first.example');
    await user.type(project, '-draft');
    try {
      await user.selectOptions(through, 'slow');
      await waitFor(() => expect(requests).toContain('slow'));
      expect(region).toBeDisabled();
      expect(project).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Create it' })).toBeDisabled();
      await user.selectOptions(through, 'last');
      await waitFor(() => expect(project).toHaveValue('last'));
    } finally {
      release();
    }
    expect(region).toHaveValue('eu');
    expect(screen.queryByLabelText('PostHog host')).toBeNull();
    await user.selectOptions(region, 'custom');
    await user.type(screen.getByLabelText('PostHog host'), 'https://last.example');
    await user.selectOptions(region, 'eu');
    expect(screen.queryByLabelText('PostHog host')).toBeNull();
    await user.type(project, '-edit');
    await user.click(screen.getByRole('button', { name: 'Create it' }));
    await waitFor(() =>
      expect(recorded.some((r) => r.method === 'POST' && r.path === '/v1/sinks')).toBe(true),
    );
    expect(recorded.filter((r) => r.method === 'PATCH')).toMatchObject([
      { path: '/v1/connections/last', body: { config: { projectId: 'last-edit' } } },
    ]);
    expect(recorded.find((r) => r.method === 'PATCH')?.body).toEqual({
      config: { projectId: 'last-edit' },
      expected: { config: { projectId: 'last' } },
    });
  });

  it('pages through analytics erasures separately from the latest successful write', async () => {
    const sink = {
      ...SINKS[0],
      id: 'analytics-1',
      name: 'Analytics',
      kind: 'analytics',
      mapping: 'amplitude',
      subject: 'activity',
      topics: ['activity.created'],
      config: { user_key: 'member_id' },
    };
    let unfiltered = true;
    const requests = Array.from({ length: 11 }, (_, i) => ({
      id: `receipt-${i}`,
      memberId: `member-${i}`,
      sentAt: '2026-12-14T12:00:00Z',
      farId: 'vendor-user-id',
      status: 'sent',
      action: 'redact',
      deletion: {
        state: 'requested',
        vendorStatus: 'staging',
        days: ['2026-12-26'],
        references: [`job-${i}`],
        userIds: ['erased@example.test'],
        confirmation: { userIds: ['erased@example.test'] },
        counts: { persons_found: 1, persons_queued_for_deletion: 2 },
      },
    }));
    server.use(
      http.get('/v1/sinks', () => HttpResponse.json({ sinks: [sink] })),
      http.get('/v1/sink-deliveries', ({ request }) => {
        const params = new URL(request.url).searchParams;
        if (params.get('requested_erasures') === 'true' && params.get('sink_id') === sink.id) {
          if (unfiltered) {
            unfiltered = false;
            return HttpResponse.json({
              deliveries: [{ ...requests[0], status: 'pending' }],
              total: 99,
            });
          }
          const offset = Number(params.get('offset'));
          return HttpResponse.json({
            deliveries: requests.slice(offset, offset + Number(params.get('limit'))),
            total: requests.length,
          });
        }
        const deliveries =
          params.get('status') === 'sent'
            ? [
                {
                  id: 'latest',
                  action: 'upsert',
                  status: 'sent',
                  memberId: 'unrelated',
                  updatedAt: iso(0),
                },
              ]
            : [];
        return HttpResponse.json({ deliveries, total: deliveries.length });
      }),
    );
    const { user, queryClient } = mountAt(
      '/settings?section=destinations&destination=sink:analytics-1',
    );
    const error = await screen.findByText(/Could not load erasure requests/);
    expect(screen.queryByRole('region', { name: 'Requested erasures' })).toBeNull();
    await user.click(within(error).getByRole('button', { name: 'Try again' }));
    const region = async () =>
      within(await screen.findByRole('region', { name: 'Requested erasures' }));
    const first = await region();
    expect(first.getAllByRole('listitem')).toHaveLength(10);
    const cached = queryClient.getQueryData([
      'sink-deliveries',
      sink.id,
      'requested-erasures',
      0,
      10,
    ]);
    expect(cached).toMatchObject({ total: 11 });
    expect(JSON.stringify(cached)).not.toMatch(
      /vendor-user-id|erased@example|confirmation|userIds/,
    );
    expect(first.getAllByText('1 person found')).toHaveLength(10);
    expect(first.getAllByText('2 persons queued for deletion')).toHaveLength(10);
    expect(first.getAllByRole('time')[0]).toHaveAttribute('datetime', '2026-12-14T12:00:00Z');
    expect(first.getByText('member-0')).toBeVisible();
    expect(first.getByText('member-1')).toBeVisible();
    expect(first.queryByText('unrelated')).toBeNull();
    expect(first.getAllByText('Scheduled for 2026-12-26')).toHaveLength(10);
    expect(first.getByText(/confirm completed erasure/)).toBeVisible();
    await user.click(first.getByRole('button', { name: 'Next' }));
    await screen.findByText('member-10');
    const last = await region();
    expect(last.getAllByRole('listitem')).toHaveLength(1);
    expect(last.getByText(/job-10/)).toBeVisible();
    expect(last.getByRole('button', { name: 'Next' })).toBeDisabled();
    await user.click(last.getByRole('button', { name: 'Previous' }));
    expect(await screen.findByText('member-0')).toBeVisible();
  });

  it('shows held IDs and warning and requires a reason before confirming vendor deletion', async () => {
    const warning =
      'Confirming asks Amplitude to delete everything it holds for this user ID, including your own product data that Datum never sent. Close instead if you only want Datum to stop sending.';
    const delivery = {
      id: 'held-1',
      sinkId: 'sink-1',
      status: 'pending',
      action: 'redact',
      lastError: 'awaiting_admin_confirmation',
      hint: warning,
      deletion: {
        state: 'awaiting_admin_confirmation',
        userIds: ['ada@example.com'],
        vendorStatus: 'unknown',
        confirmation: { userIds: ['ada@example.com'] },
      },
    };
    const calls: Record<string, unknown>[] = [];
    server.use(
      http.get('/v1/sink-deliveries', ({ request }) =>
        HttpResponse.json(
          new URL(request.url).searchParams.get('held_erasures') === 'true'
            ? { deliveries: [delivery], total: 1 }
            : { deliveries: [], total: 0 },
        ),
      ),
      http.post('/v1/sink-deliveries/held-1/close-erasure', async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        calls.push(body);
        return HttpResponse.json({
          status: body.confirm ? 'confirmed' : 'preview',
          delivery,
          warning,
          hint: warning,
        });
      }),
    );
    const { user } = await openSinks();
    await user.click(await screen.findByRole('link', { name: 'Champions → HubSpot' }));
    expect(await screen.findByText(warning)).toBeVisible();
    expect(screen.getByText('User IDs: ada@example.com')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Confirm vendor deletion…' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Confirm vendor deletion?' }));
    await waitFor(() => expect(dialog.getByText(warning)).toBeVisible());
    expect(dialog.getByRole('button', { name: 'Confirm vendor deletion' })).toBeDisabled();
    expect(calls).toEqual([{ confirm: false, action: 'confirm_vendor_deletion' }]);
    await user.type(
      dialog.getByLabelText('Request or ticket reference (no personal details)'),
      'TICKET-1',
    );
    await user.click(dialog.getByRole('button', { name: 'Confirm vendor deletion' }));
    await waitFor(() =>
      expect(calls).toContainEqual({
        confirm: true,
        action: 'confirm_vendor_deletion',
        reason: 'TICKET-1',
      }),
    );
  });

  it('offers only reviewed piece connections to write through', async () => {
    server.use(
      http.get('/v1/connections', () =>
        HttpResponse.json({
          connections: [
            PIECE,
            {
              id: 'conn-slack',
              kind: 'slack',
              connector: 'slack',
              name: 'Slack',
              status: 'active',
              hasCredentials: true,
              createdAt: new Date().toISOString(),
              identityCount: 10,
            },
          ],
        }),
      ),
    );
    const { user } = await openSinks();
    await addSink(user);
    const through = await screen.findByLabelText('Through');
    expect(within(through).getByRole('option', { name: 'HubSpot' })).toBeVisible();
    // Slack is a source, not something a sink may write through: it is absent
    // rather than present-and-refused.
    expect(within(through).queryByRole('option', { name: 'Slack' })).toBeNull();
  });

  it('says when the chosen vendor has no connection, and links to its connect form (F-sinks-1)', async () => {
    server.use(http.get('/v1/connections', () => HttpResponse.json({ connections: [PIECE] })));
    const { user } = await openSinks();
    await addSink(user);
    // HubSpot has one; Salesforce does not, and a HubSpot connection cannot carry it.
    expect(await screen.findByLabelText('Through')).toBeVisible();
    await user.selectOptions(screen.getByLabelText('Write to'), 'salesforce');
    expect(await screen.findByText(/No Salesforce connection yet/)).toBeVisible();
    expect(screen.queryByLabelText('Through')).toBeNull();
    expect(screen.getByRole('link', { name: 'Connect Salesforce →' })).toHaveAttribute(
      'href',
      '/destinations/connect/piece%3Asalesforce',
    );
  });

  it('says a vendor this instance cannot run is unavailable (F-sinks-4)', async () => {
    server.use(
      http.get('/v1/connections', () => HttpResponse.json({ connections: [] })),
      http.get('/v1/connectors/:kind', ({ params }) =>
        HttpResponse.json({
          kind: params.kind,
          availability:
            params.kind === 'piece:postgres'
              ? { available: false, message: 'unavailable' }
              : { available: true },
        }),
      ),
    );
    const { user } = await openSinks();
    await addSink(user, 'Warehouse sync');
    await user.selectOptions(await screen.findByLabelText('Write to'), 'postgres');
    expect(await screen.findByText(/Postgres isn’t available on this instance/)).toBeVisible();
    expect(screen.queryByRole('link', { name: 'Connect Postgres →' })).toBeNull();
  });

  it('authorises a HubSpot connection for sinks through the connect route (F-sinks-2)', async () => {
    server.use(http.get('/v1/connections', () => HttpResponse.json({ connections: [PIECE] })));
    const assign = vi.fn();
    const original = window.location;
    Object.defineProperty(window, 'location', {
      value: { ...original, origin: original.origin, assign },
      configurable: true,
    });
    try {
      const { user } = await openSinks();
      await addSink(user);
      await user.selectOptions(await screen.findByLabelText('Through'), 'conn-hubspot');
      await user.click(screen.getByRole('button', { name: 'Authorise for sinks' }));
      await waitFor(() => expect(assign).toHaveBeenCalled());
      const call = recorded.find(
        (r) => r.method === 'POST' && r.path === '/v1/connections/conn-hubspot/connect',
      );
      expect(bodyOf(call)).toEqual({ scopes: 'sinks' });
    } finally {
      Object.defineProperty(window, 'location', { value: original, configurable: true });
    }
  });

  it('creates a sink switched off, with the audience it was given', async () => {
    server.use(http.get('/v1/connections', () => HttpResponse.json({ connections: [PIECE] })));
    const { user } = await openSinks();
    await addSink(user);
    await user.type(await screen.findByLabelText('Call it'), 'Customers → HubSpot');
    await user.selectOptions(screen.getByLabelText('Through'), 'conn-hubspot');
    await user.click(screen.getByRole('button', { name: 'Create it' }));
    await waitFor(() =>
      expect(recorded.some((r) => r.method === 'POST' && r.path === '/v1/sinks')).toBe(true),
    );
    const body = bodyOf(recorded.find((r) => r.method === 'POST' && r.path === '/v1/sinks'));
    expect(body.name).toBe('Customers → HubSpot');
    expect(body.mapping).toBe('hubspot');
    expect(body.connection_id).toBe('conn-hubspot');
    // Not sent as `true`: the server's default is off and `verify` is what
    // turns it on, so the form does not get to say otherwise.
    expect(body.enabled).toBeUndefined();
  });

  /**
   * A saved filter is an audience this form cannot draw, and the one thing it
   * must not do is silently replace it with "everybody".
   *
   * `filter` is replaced whole rather than merged, so a form that always sends
   * the segment picker's value turns a sink aimed at eleven customers into one
   * aimed at the whole community — and the next backfill writes every one of
   * them into somebody's CRM. Renaming a sink is not consent to that.
   */
  it('keeps a saved filter when something else on the sink is edited', async () => {
    server.use(
      http.get('/v1/sinks', () =>
        HttpResponse.json({
          sinks: [
            {
              ...SINKS[0],
              name: 'A filter → HubSpot',
              filter: {
                filter: { all: [{ field: 'contact.tags', op: 'contains', value: 'vip' }] },
              },
            },
          ],
        }),
      ),
    );
    const { user } = await openSinks();
    // The row says so too: "the whole community" is what this sink is not.
    expect(await screen.findByRole('link', { name: 'A filter → HubSpot' })).toBeVisible();
    await user.click(await screen.findByRole('link', { name: 'A filter → HubSpot' }));
    await user.type(await screen.findByLabelText('Call it'), ' (renamed)');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(recorded.some((r) => r.method === 'PATCH')).toBe(true));
    const body = bodyOf(recorded.find((r) => r.method === 'PATCH'));
    expect(body.name).toBe('A filter → HubSpot (renamed)');
    // Nothing about the audience was asked for, so nothing about it is sent.
    expect(body.filter).toBeUndefined();
  });

  /**
   * Every far-side button, including the one inside the form. `send_sink_test`
   * upserts a real person into a real CRM on a click, which is the same
   * consequence as Verify and Backfill and needs the same sentence first.
   */
  it('asks before sending one person, and sends nothing if you cancel', async () => {
    const { user } = await openSinks();
    await user.click(
      (await menuOf(user, 'Champions → HubSpot')).getByRole('menuitem', { name: 'Edit' }),
    );
    await user.type(await screen.findByLabelText('A person’s id'), 'mem-slack:priya.r');
    await user.click(screen.getByRole('button', { name: 'Send one person' }));
    const dialog = within(await screen.findByRole('dialog', { name: /^Send one person/ }));
    expect(dialog.getByText(/real record/)).toBeVisible();
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(recorded.some((r) => r.path.endsWith('/test'))).toBe(false);

    await user.click(screen.getByRole('button', { name: 'Send one person' }));
    await user.click(
      within(await screen.findByRole('dialog', { name: /^Send one person/ })).getByRole('button', {
        name: 'Send it',
      }),
    );
    await waitFor(() =>
      expect(recorded.some((r) => r.path === '/v1/sinks/sink-1/test')).toBe(true),
    );
    expect(bodyOf(recorded.find((r) => r.path === '/v1/sinks/sink-1/test'))).toEqual({
      member_id: 'mem-slack:priya.r',
    });
    expect(await screen.findByText('Written to record 4207.')).toBeVisible();
  });

  it('does not call a successful write a new record when the provider omits its id', async () => {
    server.use(
      http.post('/v1/sinks/sink-2/test', () =>
        HttpResponse.json({
          sinkId: 'sink-2',
          memberId: 'mem-slack:priya.r',
          deliveryId: 'sd-test',
          status: 'sent',
          properties: { member_id: 'mem-slack:priya.r' },
        }),
      ),
    );
    const { user } = await openSinks();
    await user.click(await screen.findByRole('link', { name: 'Everybody → Snowflake' }));
    await user.type(await screen.findByLabelText('A person’s id'), 'mem-slack:priya.r');
    await user.click(screen.getByRole('button', { name: 'Send one person' }));
    await user.click(
      within(await screen.findByRole('dialog', { name: /^Send one person/ })).getByRole('button', {
        name: 'Send it',
      }),
    );
    expect(await screen.findByText('Record written.')).toBeVisible();
    expect(screen.queryByText(/Written as a new record/)).toBeNull();
  });

  it('tests an organization sink with an organization, sent as organisation_id', async () => {
    const { user } = await openSinks();
    await user.click(await screen.findByRole('link', { name: 'Accounts → HubSpot' }));
    await user.type(
      await screen.findByLabelText('An organization’s id or domain:key'),
      'domain:acme.io',
    );
    expect(screen.queryByLabelText('A person’s id')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Send one organization' }));
    await user.click(
      within(await screen.findByRole('dialog', { name: /^Send one organization/ })).getByRole(
        'button',
        { name: 'Send it' },
      ),
    );
    await waitFor(() =>
      expect(recorded.some((r) => r.path === '/v1/sinks/sink-3/test')).toBe(true),
    );
    expect(bodyOf(recorded.find((r) => r.path === '/v1/sinks/sink-3/test'))).toEqual({
      organisation_id: 'domain:acme.io',
    });
  });

  /**
   * A sink subscribing to nothing delivers nothing, silently, while reading as
   * enabled. The schema refuses an empty topic list; the form must not offer to
   * send one and then render the 400 as a toast.
   */
  it('will not save a sink that subscribes to nothing', async () => {
    server.use(http.get('/v1/connections', () => HttpResponse.json({ connections: [PIECE] })));
    const { user } = await openSinks();
    await addSink(user);
    await user.type(await screen.findByLabelText('Call it'), 'Nothing → HubSpot');
    await user.selectOptions(screen.getByLabelText('Through'), 'conn-hubspot');
    for (const box of screen.getAllByRole('checkbox')) await user.click(box);
    expect((screen.getByRole('button', { name: 'Create it' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(screen.getByText(/at least one/)).toBeVisible();
  });

  /**
   * Which of the two things a sink writes, on the row.
   *
   * "Champions → HubSpot" and "Accounts → HubSpot" are the same mapping family
   * and the same connection, so telling them apart by their names is telling
   * them apart by whatever somebody typed. The chip is the fact; the delivery
   * line carries the company's name where a member's would be.
   */
  it('says whether a sink writes people or organizations', async () => {
    await openSinks();
    const row = await rowOf('Accounts → HubSpot');
    expect(within(row).getByText('Sink · organizations')).toBeVisible();
    const people = await rowOf('Champions → HubSpot');
    expect(within(people).getByText('Sink · members')).toBeVisible();
    // Its audience is every organisation, not "the whole community": a company
    // is not in a segment.
    expect(within(row).getByText('organisation.created')).toBeVisible();
    await waitFor(() => expect(screen.getByText(/Last wrote Acme/)).toBeVisible());
  });

  /**
   * The delivery line puts a preposition between the name and the date.
   * "last wrote Acme 14 Sep 2026" reads as a company whose name has a date in
   * it; the member row, which has no name to carry, has to come out as a
   * sentence too rather than as a bare "last wrote 14 Sep 2026".
   */
  it('separates the name it wrote from the day it wrote it', async () => {
    await openSinks();
    const today = dayMonthYear(iso(0));
    const organisations = await rowOf('Accounts → HubSpot');
    await waitFor(() =>
      expect(
        within(organisations).getByText(new RegExp(`Last wrote Acme on ${today}`)),
      ).toBeVisible(),
    );
    const people = await rowOf('Champions → HubSpot');
    await waitFor(() =>
      expect(within(people).getByText(new RegExp(`Last wrote on ${today}`))).toBeVisible(),
    );
  });

  /**
   * The form must not let somebody build a sink the engine will refuse: an
   * organisation mapping takes the `organisation.*` topics and no segment.
   */
  it('follows the mapping’s subject when the topics and the audience change', async () => {
    server.use(http.get('/v1/connections', () => HttpResponse.json({ connections: [PIECE] })));
    const { user } = await openSinks();
    await addSink(user);
    expect(await screen.findByLabelText('somebody new')).toBeVisible();
    await user.selectOptions(screen.getByLabelText('Write to'), 'hubspot-companies');
    expect(await screen.findByLabelText('a new organization')).toBeVisible();
    expect(screen.getByLabelText('one that stopped being derived')).toBeVisible();
    expect(screen.queryByLabelText('somebody new')).toBeNull();
    const about = screen.getByLabelText('About') as HTMLSelectElement;
    expect([...about.options].map((o) => o.text)).toEqual([
      'every organization',
      'organizations matching a filter',
    ]);
  });
});

describe('organization sink audiences', () => {
  const prepare = async () => {
    server.use(
      http.get('/v1/connections', () => HttpResponse.json({ connections: [PIECE] })),
      http.post('/v1/organisation-sets/preview', async ({ request }) => {
        recorded.push({
          method: 'POST',
          path: '/v1/organisation-sets/preview',
          body: await request.json(),
          search: new URLSearchParams(),
        });
        return HttpResponse.json({ count: 1 });
      }),
    );
    const { user } = await openSinks();
    await addSink(user);
    await user.type(await screen.findByLabelText('Call it'), 'Synthetic companies');
    await user.selectOptions(screen.getByLabelText('Through'), 'conn-hubspot');
    await user.selectOptions(screen.getByLabelText('Write to'), 'hubspot-companies');
    await user.selectOptions(screen.getByLabelText('About'), '__organisation_filter__');
    return user;
  };

  it('requires a current preview and creates an exact organization audience', async () => {
    const user = await prepare();
    const create = screen.getByRole('button', { name: 'Create it' });
    expect(create).toBeDisabled();
    await user.type(
      screen.getByLabelText('Add a value for Organization key or id'),
      'domain:synthetic.example.com{Enter}',
    );
    expect(create).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Preview audience' }));
    await screen.findByText('1 organization matches.');
    expect(create).toBeEnabled();
    await user.click(create);
    await waitFor(() =>
      expect(recorded.some((r) => r.method === 'POST' && r.path === '/v1/sinks')).toBe(true),
    );
    const body = bodyOf(recorded.find((r) => r.method === 'POST' && r.path === '/v1/sinks'));
    expect(body.filter).toEqual({
      filter: {
        all: [{ field: 'organisation.key', op: 'any_of', value: ['domain:synthetic.example.com'] }],
      },
    });
    expect(body.enabled).toBeUndefined();
    expect(body.topics).toEqual([
      'organisation.created',
      'organisation.updated',
      'organisation.dissolved',
    ]);
  });

  it('invalidates the preview when the organization audience changes', async () => {
    const user = await prepare();
    const input = screen.getByLabelText('Add a value for Organization key or id');
    await user.type(input, 'domain:synthetic.example.com{Enter}');
    await user.click(screen.getByRole('button', { name: 'Preview audience' }));
    await screen.findByText('1 organization matches.');
    await user.type(input, 'domain:another.example.com{Enter}');
    expect(screen.getByRole('button', { name: 'Create it' })).toBeDisabled();
    expect(screen.queryByText('1 organization matches.')).toBeNull();
  });

  const refusePreview = (message: string) =>
    server.use(
      http.post('/v1/organisation-sets/preview', () =>
        HttpResponse.json({ error: { code: 'USAGE', message } }, { status: 400 }),
      ),
    );

  it('says a refused preview once, on the row it is about', async () => {
    const user = await prepare();
    refusePreview('all[0].value: that key is not valid');
    const input = screen.getByLabelText('Add a value for Organization key or id');
    await user.type(input, 'domain:synthetic.example.com{Enter}');
    await user.click(screen.getByRole('button', { name: 'Preview audience' }));
    await screen.findByText('That key is not valid');
    expect(screen.getAllByText('That key is not valid')).toHaveLength(1);
    expect(screen.queryByText(/all\[0\]/)).toBeNull();
  });

  it('still says a refusal no row can claim, and forgets it when the filter changes', async () => {
    const user = await prepare();
    refusePreview('The filter could not be checked');
    const input = screen.getByLabelText('Add a value for Organization key or id');
    await user.type(input, 'domain:synthetic.example.com{Enter}');
    await user.click(screen.getByRole('button', { name: 'Preview audience' }));
    await screen.findByRole('alert');
    expect(screen.getByRole('alert')).toHaveTextContent('The filter could not be checked');
    await user.type(input, 'domain:another.example.com{Enter}');
    expect(screen.queryByText('The filter could not be checked')).toBeNull();
  });

  it('preserves an existing organization filter unless its audience is explicitly edited', async () => {
    const existing = SINKS.find((sink) => sink.subject === 'organisation');
    server.use(
      http.get('/v1/sinks', () =>
        HttpResponse.json({
          sinks: [
            {
              ...existing,
              filter: {
                filter: {
                  field: 'organisation.key',
                  op: 'any_of',
                  value: ['domain:existing.example.com'],
                },
              },
            },
          ],
        }),
      ),
    );
    const { user } = await openSinks();
    await user.click(await screen.findByRole('link', { name: 'Accounts → HubSpot' }));
    await user.type(await screen.findByLabelText('Call it'), ' renamed');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(recorded.some((r) => r.method === 'PATCH')).toBe(true));
    expect(bodyOf(recorded.find((r) => r.method === 'PATCH')).filter).toBeUndefined();
  });

  it('does not carry an organization filter into a member mapping', async () => {
    const user = await prepare();
    await user.type(
      screen.getByLabelText('Add a value for Organization key or id'),
      'domain:synthetic.example.com{Enter}',
    );
    await user.selectOptions(screen.getByLabelText('Write to'), 'hubspot');
    expect(screen.queryByRole('group', { name: 'Organization audience' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Create it' }));
    await waitFor(() =>
      expect(recorded.some((r) => r.method === 'POST' && r.path === '/v1/sinks')).toBe(true),
    );
    expect(
      bodyOf(recorded.find((r) => r.method === 'POST' && r.path === '/v1/sinks')).filter,
    ).toEqual({});
  });
});

describe('a member page', () => {
  it('says where a copy of this person went, with the id over there', async () => {
    const { user } = mountAt('/members/mem-slack:priya.r');
    const chips = await screen.findByTestId('member-sinks');
    expect(within(chips).getByText(/In Champions → HubSpot as/)).toBeVisible();
    expect(within(chips).getByText('4207')).toBeVisible();
    // And it leads to the sink: "why is this person in our CRM?" is answered by
    // its audience and its mapping, one click away.
    await user.click(within(chips).getByRole('button'));
    expect(await screen.findByRole('link', { name: 'Champions → HubSpot' })).toBeVisible();
  });

  it('shows nothing at all when nothing has been written', async () => {
    server.use(
      http.get('/v1/sink-deliveries', () =>
        HttpResponse.json({ deliveries: [], total: 0, records: [] }),
      ),
    );
    mountAt('/members/mem-slack:priya.r');
    // The identity chips render, so the header is up; the sink row is simply
    // absent — "no sinks" is a fact about the workspace, not about this person.
    await screen.findByTestId('member-segments');
    await waitFor(() => expect(screen.queryByTestId('member-sinks')).toBeNull());
  });
});

it('keeps backfill open and recounts a changed audience before confirming again', async () => {
  const held = deferredResponse();
  const writes: unknown[] = [];
  let count = 0;
  server.use(
    http.post('/v1/sinks/:id/backfill', async ({ request }) => {
      const body = (await request.json()) as { preview?: boolean };
      if (body.preview) {
        if (++count === 2) await held.promise;
        return HttpResponse.json({
          scopeVersion: String(count).repeat(64),
          preview: { users: count + 10, events: 0, groups: 0 },
        });
      }
      writes.push(body);
      if (writes.length === 1)
        return HttpResponse.json(
          { error: { code: 'CONFLICT', message: 'Preview again.' } },
          { status: 409 },
        );
      return HttpResponse.json({ id: 'sink-1', queued: true });
    }),
  );
  const { user } = await openSinks();
  await user.click(
    (await menuOf(user, 'Champions → HubSpot')).getByRole('menuitem', { name: 'Backfill' }),
  );
  const dialog = within(await screen.findByRole('dialog', { name: /^Backfill / }));
  const start = () => dialog.getByRole('button', { name: /Start the backfill/ });
  await dialog.findByText(/This will send 11 people/);
  await user.click(start());
  await dialog.findByText(/audience or settings changed/i);
  expect(start()).toBeDisabled();
  expect(dialog.queryByText(/This will send 11 people/)).toBeNull();
  held.resolve();
  await dialog.findByText(/This will send 12 people/);
  expect(start()).toBeEnabled();
  await user.click(start());
  await waitFor(() =>
    expect(writes).toEqual([{ scope_version: '1'.repeat(64) }, { scope_version: '2'.repeat(64) }]),
  );
});

it('blocks backfill during a refetch and after failure, then uses the visible count', async () => {
  const held = deferredResponse();
  const writes: unknown[] = [];
  let count = 0;
  server.use(
    http.post('/v1/sinks/:id/backfill', async ({ request }) => {
      const body = (await request.json()) as { preview?: boolean };
      if (body.preview) {
        if (++count === 2) {
          await held.promise;
          return HttpResponse.error();
        }
        return HttpResponse.json({
          scopeVersion: String(count).repeat(64),
          preview: { users: count + 10, events: 0, groups: 0 },
        });
      }
      writes.push(body);
      if (writes.length === 1) return HttpResponse.error();
      return HttpResponse.json({ id: 'sink-1', queued: true });
    }),
  );
  const { user, queryClient } = await openSinks();
  const open = async () =>
    user.click(
      (await menuOf(user, 'Champions → HubSpot')).getByRole('menuitem', { name: 'Backfill' }),
    );
  await open();
  const start = () => screen.getByRole('button', { name: /Start the backfill/ });
  await screen.findByText(/This will send 11 people/);
  act(() => {
    void queryClient.invalidateQueries({ queryKey: ['sink-backfill-preview'] });
  });
  await waitFor(() => expect(start()).toBeDisabled());
  expect(screen.queryByText(/This will send 11 people/)).toBeNull();
  held.resolve();
  await screen.findByText(/Could not count the records/);
  expect(start()).toBeDisabled();
  await user.click(screen.getByRole('button', { name: 'Try again' }));
  await screen.findByText(/This will send 13 people/);
  await user.click(start());
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await open();
  await screen.findByText(/This will send 14 people/);
  await user.click(start());
  await waitFor(() =>
    expect(writes).toEqual([{ scope_version: '3'.repeat(64) }, { scope_version: '4'.repeat(64) }]),
  );
});

it('shows why the server refused the backfill preview and offers a retry', async () => {
  server.use(
    http.post('/v1/sinks/:id/backfill', () =>
      HttpResponse.json(
        { error: { code: 'USAGE', message: 'Choose a valid email property.' } },
        { status: 400 },
      ),
    ),
  );
  const { user } = await openSinks();
  await user.click(
    (await menuOf(user, 'Champions → HubSpot')).getByRole('menuitem', { name: 'Backfill' }),
  );
  const dialog = within(await screen.findByRole('dialog', { name: /^Backfill / }));
  expect(await dialog.findByText(/Choose a valid email property/)).toBeVisible();
  expect(dialog.getByRole('button', { name: 'Try again' })).toBeEnabled();
  expect(dialog.getByRole('button', { name: 'Start the backfill' })).toBeDisabled();
});
