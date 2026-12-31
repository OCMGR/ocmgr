/**
 * What a reader far from Greenwich sees. An event that happened at an instant
 * is dated on the reader's own calendar; a join date, which an import can give
 * as a day with no time, keeps the UTC day it was stored under.
 */
import { act, fireEvent, screen, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cardMeta } from '../src/lib/language.js';
import { memberTotalAsOf } from '../src/lib/member-total.js';
import { joinedDay, monthYear, sameZone } from '../src/lib/since.js';
import { deferredResponse, mountAt } from './render.js';
import { MEMBER, ORGANISATIONS, SINKS, server, setAuth } from './server.js';

/** 5pm on 1 October in Los Angeles, and already the 2nd in UTC. */
const EVENING = '2026-10-02T00:00:00Z';

beforeEach(() => vi.stubEnv('TZ', 'America/Los_Angeles'));
afterEach(() => vi.unstubAllEnvs());

describe('a reader in Los Angeles', () => {
  it('sees one calendar in a member’s history, with its deliveries', async () => {
    const delivery = {
      id: 'sent',
      activityId: 'event-0',
      status: 'sent',
      ruleName: 'Wins',
      destinationName: '#community-wins',
      postedAt: EVENING,
    };
    server.use(
      http.get('/v1/activity', () =>
        HttpResponse.json({
          events: [
            {
              id: 'event-0',
              memberId: 'mem-1',
              source: 'discourse',
              type: 'post',
              isContribution: true,
              displayName: 'Priya Raman',
              title: 'Contribution 0',
              occurredAt: EVENING,
            },
          ],
          total: 1,
        }),
      ),
      http.get('/v1/routing-deliveries', () =>
        HttpResponse.json({ deliveries: [delivery], total: 1 }),
      ),
    );
    const { user } = mountAt('/members/mem-1');
    const history = await screen.findByRole('region', { name: 'Contribution history' });
    expect(await within(history).findByText('Routed → #community-wins · 1 Oct')).toBeVisible();
    expect(within(history).getByText('17:00').closest('time')).toHaveTextContent('1 Oct 17:00');

    await user.click(screen.getByText('Delivery history'));
    const log = await screen.findByText(/^Wins → #community-wins/);
    expect(log.querySelector('time')).toHaveTextContent('1 Oct 2026, 17:00');
  });

  it('sees when the Members total was counted on their own clock', () => {
    expect(
      memberTotalAsOf({
        total: 10000,
        totalCapped: true,
        estimatedTotal: 553214,
        estimatedAt: '2026-12-11T20:00:00Z',
      }),
    ).toBe('as of 12:00');
  });

  it('sees the date a sink was archived where they are', async () => {
    server.use(
      http.get('/v1/sinks', () =>
        HttpResponse.json({ sinks: [{ ...SINKS[1], enabled: false, archivedAt: EVENING }] }),
      ),
    );
    mountAt('/settings?section=destinations&destination=sink:sink-2');
    expect(await screen.findByText(/Archived on/)).toHaveTextContent('Archived on 1 Oct 2026.');
  });

  it('dates the first activity locally and keeps a midnight join date intact', () => {
    const firstSeen = '2026-03-01T00:30:00Z';
    expect.soft(monthYear(firstSeen)).toBe('Feb 2026');
    expect.soft(joinedDay(firstSeen)).toBe('28 Feb 2026');
    expect(monthYear('2026-03-01T00:00:00Z')).toBe('Mar 2026');
    expect(joinedDay('2026-03-01T00:00:00Z')).toBe('1 Mar 2026');
  });

  it('sees the local day of a Common Room snapshot', async () => {
    server.use(
      http.get('/v1/activity/tone-summary', () =>
        HttpResponse.json({ threads: 0, by_label: {}, unclear: 0, negative_threads: [] }),
      ),
      http.get('/v1/organisations/:id', () =>
        HttpResponse.json({
          ...ORGANISATIONS[0],
          people: [],
          limit: 25,
          sourceAssertions: [
            {
              migrationId: 'm1',
              sourceId: 's1',
              name: 'Lattice',
              extractedAt: EVENING,
              reportedEmployees: null,
              reportedContacts: null,
            },
          ],
        }),
      ),
    );
    const { user } = mountAt('/organisations/domain:lattice.com');
    await user.click(await screen.findByRole('button', { name: 'More details' }));
    expect(await screen.findByText(/Lattice · snapshot/)).toHaveTextContent('snapshot 1 Oct 2026');
  });

  it('sees the joined date an import gave, in the same month everywhere', async () => {
    const firstSeen = '2024-03-01T00:00:00.000Z';
    expect(cardMeta({ source: 'csv', firstSeen } as Parameters<typeof cardMeta>[0])).toMatch(
      /joined Mar 2024$/,
    );
    server.use(
      http.get('/v1/members/:id', () =>
        HttpResponse.json({
          ...MEMBER,
          firstSeen,
          identities: MEMBER.identities.map((identity) => ({ ...identity, firstSeen })),
        }),
      ),
    );
    const { user } = mountAt('/members/mem-1');
    await user.click(await screen.findByRole('button', { name: 'Explain' }));
    expect((await screen.findAllByText(/joined 1 Mar 2024/)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/29 Feb 2024/)).toBeNull();
  });
});

describe('the morning summary', () => {
  const settings = {
    target: 'personal',
    connection: 'conn-slack',
    destination: 'U1',
    enabled: true,
    events: ['opened'],
    daily: ['assign'],
    first_failure: false,
    summary: true,
    time: '07:35',
    timezone: 'Europe/London',
  };
  const open = (timezone: string, pending?: Promise<void>) => {
    setAuth({ attentionAlerts: true, workflows: true });
    const saved: { timezone: string }[] = [];
    server.use(
      http.get('/v1/attention', () => HttpResponse.json({ items: [] })),
      http.get('/v1/attention-notifications', () =>
        HttpResponse.json({ settings: { ...settings, timezone } }),
      ),
      http.put('/v1/attention-notifications', async ({ request }) => {
        const body = (await request.json()) as { timezone: string };
        saved.push(body);
        await pending;
        return HttpResponse.json({ settings: { ...settings, ...body } });
      }),
    );
    return { ...mountAt('/attention?preferences=true'), saved };
  };

  it('drops daily reminders when an initially off summary is turned on and back off', async () => {
    const { user, saved } = open('Europe/London');
    server.use(
      http.get('/v1/attention-notifications', () =>
        HttpResponse.json({ settings: { ...settings, summary: false, daily: [] } }),
      ),
    );
    await user.selectOptions(await screen.findByLabelText('A request needs my input'), 'daily');
    const summary = screen.getByLabelText('Weekdays at');
    expect(summary).toBeChecked();
    await user.click(summary);
    await user.click(screen.getByRole('button', { name: 'Save preferences' }));
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toMatchObject({ enabled: true, summary: false, daily: [] });
  });

  it('clears an old personal summary flag when saving workspace alerts', async () => {
    const { user, saved } = open('Europe/London');
    server.use(
      http.get('/v1/attention-notifications', () =>
        HttpResponse.json({
          settings: { ...settings, target: 'workspace', destination: 'CTEAM', daily: [] },
        }),
      ),
    );
    await user.click(await screen.findByRole('button', { name: 'Workspace alerts' }));
    await screen.findByText('Team alerts');
    await user.click(await screen.findByRole('button', { name: 'Save preferences' }));
    await vi.waitFor(() =>
      expect(saved[0]).toMatchObject({
        target: 'workspace',
        destination: 'CTEAM',
        summary: false,
        daily: [],
        expected: { summary: true },
      }),
    );
  });

  it('never submits workspace first-failure alerts for a personal target', async () => {
    const { user, saved } = open('Europe/London');
    server.use(
      http.get('/v1/attention-notifications', () =>
        HttpResponse.json({ settings: { ...settings, first_failure: true } }),
      ),
    );
    await user.click(await screen.findByRole('button', { name: 'Save preferences' }));
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toMatchObject({ target: 'personal', first_failure: false });
  });

  it('holds the time and the target steady while preferences are saving', async () => {
    const hold = deferredResponse();
    const { user, saved } = open('Europe/London', hold.promise);
    const time = await screen.findByLabelText('Summary time');
    fireEvent.change(time, { target: { value: '08:15' } });
    try {
      await user.click(screen.getByRole('button', { name: 'Save preferences' }));
      await vi.waitFor(() => expect(saved[0]).toMatchObject({ time: '08:15' }));
      expect(time).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Workspace alerts' })).toBeDisabled();
    } finally {
      hold.resolve();
    }
    await vi.waitFor(() => expect(screen.queryByLabelText('Summary time')).toBeNull());
  });

  it('restores editing after a failed save without losing the requested time', async () => {
    const { user } = open('Europe/London');
    const time = await screen.findByLabelText('Summary time');
    server.use(
      http.put('/v1/attention-notifications', () => new HttpResponse(null, { status: 403 })),
    );
    fireEvent.change(time, { target: { value: '08:15' } });
    const save = screen.getByRole('button', { name: 'Save preferences' });
    await user.click(save);
    await screen.findByText('Check your account, connection and permissions.');
    expect(time).toBeEnabled();
    expect(time).toHaveValue('08:15');
    expect(save).toBeEnabled();
    // Another target's settings did not fail, and neither did the saved ones on return.
    await user.click(screen.getByRole('button', { name: 'Workspace alerts' }));
    await user.click(screen.getByRole('button', { name: 'My notifications' }));
    expect(await screen.findByLabelText('Summary time')).toHaveValue('07:35');
    expect(screen.queryByText('Check your account, connection and permissions.')).toBeNull();
  });

  it('requires a summary time only while reminders are on and keeps the saved time otherwise', async () => {
    const { user, saved } = open('Europe/London');
    const time = await screen.findByLabelText('Summary time');
    fireEvent.change(time, { target: { value: '' } });
    expect(time).toHaveAttribute('aria-invalid', 'true');
    expect(time).toHaveAccessibleDescription(/time/i);
    const save = screen.getByRole('button', { name: 'Save preferences' });
    expect(save).toBeDisabled();
    await user.click(screen.getByLabelText('Weekdays at'));
    expect(save).toBeEnabled();
    await user.click(save);
    await vi.waitFor(() =>
      expect(saved[0]).toMatchObject({ summary: false, time: settings.time, daily: [] }),
    );
  });

  it('keeps the saved time zone until the reader chooses this device’s', async () => {
    const { user, saved } = open('Europe/London');
    const zone = await screen.findByRole('combobox', { name: 'Summary time zone' });
    expect(zone).toHaveValue('Europe/London');
    await user.selectOptions(zone, 'America/Los_Angeles');
    await user.click(screen.getByRole('button', { name: 'Save preferences' }));
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]?.timezone).toBe('America/Los_Angeles');
  });

  it.each([false, true])('saves the refetched zone after choosing London=%s', async (choose) => {
    const { user, queryClient, saved } = open('Europe/London');
    const zone = await screen.findByRole('combobox', { name: 'Summary time zone' });
    expect(zone).toHaveValue('Europe/London');
    if (choose) {
      await user.selectOptions(zone, 'America/Los_Angeles');
      await user.selectOptions(zone, 'Europe/London');
    }
    server.use(
      http.get('/v1/attention-notifications', () =>
        HttpResponse.json({ settings: { ...settings, timezone: 'America/Los_Angeles' } }),
      ),
    );
    await act(() => queryClient.refetchQueries({ queryKey: ['attention'] }));
    expect(await screen.findByText('America/Los_Angeles')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Save preferences' }));
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]?.timezone).toBe('America/Los_Angeles');
  });

  it('offers the device zone for a saved fixed offset', async () => {
    open('PST');
    await screen.findByLabelText('Summary time');
    expect(screen.getByRole('combobox', { name: 'Summary time zone' })).toHaveValue('PST');
  });

  it('distinguishes fixed offsets from browser aliases in either order', () => {
    expect(sameZone('Asia/Kolkata', 'Asia/Calcutta')).toBe(true);
    expect(sameZone('PST', 'PST')).toBe(true);
    expect(sameZone('America/Los_Angeles', 'PST')).toBe(false);
  });

  it('offers no choice when both names are one zone', async () => {
    vi.stubEnv('TZ', 'Asia/Kolkata');
    open('Asia/Kolkata');
    expect(await screen.findByLabelText('Summary time')).toBeVisible();
    expect(screen.queryByRole('combobox', { name: 'Summary time zone' })).toBeNull();
    expect(screen.getByText('Asia/Kolkata')).toBeVisible();
  });
});
