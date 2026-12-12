/**
 * Connection names on accounts: "Product sign-ups (webhook)"
 * and "Meetup RSVPs (webhook)" both read "Push API" by kind, so every place an
 * account is shown names its connection when the read carried one, and the
 * Members Source filter can pick one connection as well as a kind.
 */
import { screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import { accountSource, accountSourceTitle, cardMeta } from '../src/lib/language.js';
import { mountAt } from './render.js';
import { MEMBER, recorded, reset, STATS, server } from './server.js';

const at = '2026-09-17T09:00:00.000Z';
const webhook = (id: string, name: string, identityCount: number) => ({
  id,
  kind: 'generic',
  connector: 'generic',
  name,
  status: 'active',
  internal: false,
  direction: 'source',
  hasCredentials: false,
  createdAt: at,
  identityCount,
});

const tableRequests = () =>
  recorded.filter((r) => r.path === '/v1/members' && r.search.has('include'));

beforeEach(() => {
  reset();
  try {
    globalThis.localStorage?.clear();
  } catch {
    // Nothing here depends on it.
  }
});

describe('accountSource', () => {
  it('names the connection when the read carried one, and the kind otherwise', () => {
    const signups = { source: 'generic', connectionName: 'Product sign-ups (webhook)' };
    expect(accountSource(signups)).toBe('Product sign-ups (webhook)');
    expect(accountSourceTitle(signups)).toBe('Push API · Product sign-ups (webhook)');
    expect(accountSource({ source: 'generic' })).toBe('Push API');
    expect(accountSourceTitle({ source: 'generic' })).toBe('Push API');
    // A synthetic fixture's generation details are not a name anybody reads.
    expect(
      accountSource({
        source: 'slack',
        connectionName: 'fixture slack (20000 humans, seed 7, medium)',
      }),
    ).toBe('Slack');
  });

  it('heads a review card with its connection', () => {
    expect(
      cardMeta({
        source: 'generic',
        connectionName: 'Meetup RSVPs (webhook)',
        firstSeen: '2026-03-02T00:00:00.000Z',
      } as Parameters<typeof cardMeta>[0]),
    ).toBe('Meetup RSVPs (webhook) · joined Mar 2026');
  });
});

describe('the Members screen', () => {
  it('labels each account chip by its connection', async () => {
    server.use(
      http.get('/v1/members', async ({ request }) => {
        recorded.push({
          method: 'GET',
          path: '/v1/members',
          search: new URL(request.url).searchParams,
        });
        return HttpResponse.json({
          members: [
            {
              ...MEMBER,
              accounts: [
                {
                  identityId: 'id-1',
                  source: 'generic',
                  externalId: 'app-101',
                  connectionName: 'Product sign-ups (webhook)',
                },
                {
                  identityId: 'id-2',
                  source: 'generic',
                  externalId: 'evt-008',
                  connectionName: 'Meetup RSVPs (webhook)',
                },
              ],
              pendingReview: 0,
            },
          ],
          total: 1,
          limit: 25,
          sort: 'last_seen',
        });
      }),
    );
    mountAt('/members');
    // The chip reads the connection; its title says the kind as well.
    const chip = await screen.findByTitle('Push API · Product sign-ups (webhook)');
    expect(chip).toHaveTextContent('Product sign-ups (webhook)');
    // Two connections of one kind are two labels, not "Push API" once: the
    // second is a chip or, past the cell's width, named by the overflow count.
    expect(screen.getAllByTitle(/Meetup RSVPs \(webhook\)/).length).toBeGreaterThan(0);
    expect(screen.queryByTitle('Push API')).not.toBeInTheDocument();
  });

  it('lets the Source filter pick one of two connections of a kind', async () => {
    server.use(
      http.get('/v1/stats', () =>
        HttpResponse.json({
          ...STATS,
          identities: { ...STATS.identities, bySource: { slack: 20, generic: 33 } },
          members: { ...STATS.members, bySource: { slack: 8_004, generic: 33 } },
        }),
      ),
      http.get('/v1/connections', () =>
        HttpResponse.json({
          connections: [
            webhook('c-signups', 'Product sign-ups (webhook)', 20),
            webhook('c-meetup', 'Meetup RSVPs (webhook)', 13),
          ],
        }),
      ),
    );
    const { router, user } = mountAt('/members');
    await screen.findByText('Priya Raghunathan');
    await user.click(screen.getByRole('button', { name: 'Filter' }));
    await user.click(screen.getByRole('menuitemradio', { name: 'Source' }));
    await user.click(screen.getByRole('button', { name: 'Source' }));
    const options = (await screen.findAllByRole('menuitemradio')).map((o) => o.textContent ?? '');
    // The kind, then each of its connections by name, with its accounts.
    expect(options[0]).toMatch(/Slack.*8,004/);
    expect(options[1]).toMatch(/Push API.*33/);
    expect(options[2]).toMatch(/Product sign-ups \(webhook\).*20 accounts/);
    expect(options[3]).toMatch(/Meetup RSVPs \(webhook\).*13 accounts/);

    await user.click(screen.getByRole('menuitemradio', { name: /Meetup RSVPs/ }));
    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({ connection: 'c-meetup' }),
    );
    expect(router.state.location.search).not.toHaveProperty('source');
    await waitFor(() => expect(tableRequests().at(-1)?.search.get('connection')).toBe('c-meetup'));
    expect(tableRequests().at(-1)?.search.has('source')).toBe(false);
    expect(await screen.findByText('Source is Meetup RSVPs (webhook)')).toBeVisible();
    // A segment cannot name one connection, so the list is not offered as one.
    expect(screen.queryByRole('button', { name: 'Save as segment' })).not.toBeInTheDocument();
  });

  it('reads ?connection= from the URL onto the request', async () => {
    mountAt('/members?connection=c-generic');
    await screen.findByText('Priya Raghunathan');
    await waitFor(() => expect(tableRequests().at(-1)?.search.get('connection')).toBe('c-generic'));
  });
});
