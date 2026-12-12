import { screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { expect, it } from 'vitest';
import { mountAt } from './render.js';
import { server } from './server.js';

it('loads personal CRM facts only on expansion and follows the source-fact cursor', async () => {
  const queries: URL[] = [];
  server.use(
    http.get('/v1/crm', ({ request }) => {
      const url = new URL(request.url);
      queries.push(url);
      return HttpResponse.json({
        records: [
          {
            id: url.searchParams.has('cursor') ? 'second' : 'first',
            connectionId: 'crm',
            objectType: 'company',
            externalId: url.searchParams.has('cursor') ? '10' : '9',
            source: 'hubspot',
            sourceUpdatedAt: '2026-09-11T12:00:00Z',
            fetchedAt: '2026-09-12T12:00:00Z',
            data: {
              properties: {
                name: url.searchParams.has('cursor') ? 'Second company' : 'Imported company',
                employees: '50',
              },
              propertySources: {},
              companyIds: [],
              missingProperties: ['unknown_property'],
            },
          },
        ],
        ...(url.searchParams.has('cursor') ? {} : { nextCursor: '1' }),
      });
    }),
  );
  const { user } = mountAt('/members/mem-1');
  const summary = await screen.findByText('Show all HubSpot fields');
  expect(queries).toHaveLength(0);
  await user.click(summary);
  expect(await screen.findByText('Imported company')).toBeVisible();
  expect(queries[0]?.searchParams.get('memberId')).toBe('mem-1');
  expect(queries[0]?.searchParams.get('includeData')).toBe('true');
  await user.click(await screen.findByRole('button', { name: 'Load more source facts' }));
  expect(await screen.findByText('Second company')).toBeVisible();
  await waitFor(() => expect(queries[1]?.searchParams.get('cursor')).toBe('1'));
});

it('exposes connection-scoped HubSpot facts on Sources after the Settings redesign', async () => {
  const queries: URL[] = [];
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: [
          {
            id: 'hubspot-source',
            kind: 'generic',
            connector: 'piece:hubspot',
            name: 'HubSpot',
            status: 'active',
            hasCredentials: true,
            createdAt: '2026-09-12T12:00:00Z',
            identityCount: 1,
          },
        ],
      }),
    ),
    http.get('/v1/crm', ({ request }) => {
      queries.push(new URL(request.url));
      return HttpResponse.json({ records: [] });
    }),
  );
  const { user } = mountAt('/sources?open=hubspot-source');
  const summary = await screen.findByText('HubSpot source facts');
  expect(queries).toHaveLength(0);
  await user.click(summary);
  expect(await screen.findByText('No imported HubSpot facts for this selection.')).toBeVisible();
  // Member and organisation facts sit in-line; the connection view keeps
  // its box and explanatory sentence.
  expect(screen.getByText(/These do not override your profile corrections/)).toBeVisible();
  expect(queries[0]?.searchParams.get('connectionId')).toBe('hubspot-source');
  expect(queries[0]?.searchParams.get('includeData')).toBe('true');
});

it.each([
  ['/members/mem-1', 'contact', 'title', 'CRM engineer'],
  ['/organisations/domain:lattice.com?tab=about', 'company', 'name', 'CRM company'],
])(
  'renders modeled assertions inline after lazy loading on %s',
  async (path, objectType, field, value) => {
    let reads = 0;
    server.use(
      http.get('/v1/crm', () => {
        reads += 1;
        return HttpResponse.json({
          records: [
            {
              id: 'inline',
              externalId: '9',
              connectionId: 'crm',
              source: 'hubspot',
              objectType,
              sourceUpdatedAt: '2026-09-03T12:00:00Z',
              fetchedAt: '2026-09-04T12:00:00Z',
              data: {
                properties: { [field]: value, custom_campaign: 'Unmodeled campaign' },
                propertySources: {},
                companyIds: [],
                missingProperties: [],
              },
            },
          ],
        });
      }),
    );
    const { user } = mountAt(path);
    if (objectType === 'company')
      await user.click(await screen.findByRole('button', { name: 'More details' }));
    const disclosure = await screen.findByText('Show all HubSpot fields');
    expect(reads).toBe(0);
    expect(screen.queryByText(value)).not.toBeInTheDocument();
    await user.click(disclosure);
    const modeled = await screen.findByText(value);
    expect(modeled.closest('details')).toBeNull();
    expect(screen.getByText('HubSpot · 3 Sep')).toBeVisible();
    expect(screen.getByText('Unmodeled campaign').closest('details')).not.toBeNull();
    const summary = await screen.findByText('Show all HubSpot fields (2)');
    if (objectType === 'contact') expect(modeled.closest('section')).toHaveTextContent('Profile');
    await user.click(summary);
    expect(modeled).toBeVisible();
    expect(screen.getByText('Unmodeled campaign')).not.toBeVisible();
  },
);
it('dates an inline row by when that property changed, not when the record did', async () => {
  server.use(
    http.get('/v1/crm', () =>
      HttpResponse.json({
        records: [
          {
            id: 'dated',
            externalId: '12',
            connectionId: 'crm',
            source: 'hubspot',
            objectType: 'contact',
            sourceUpdatedAt: '2026-09-03T12:00:00Z',
            fetchedAt: '2026-09-04T12:00:00Z',
            data: {
              properties: { title: 'VP Partnerships', company: 'Hubspotted Ltd' },
              // The title last changed in July; the company has no per-property
              // date, so it falls back to the record's.
              propertySources: {
                title: {
                  property: 'jobtitle',
                  updatedAt: '2026-07-21T08:00:00Z',
                  sourceType: 'CRM_UI',
                },
              },
              companyIds: [],
              missingProperties: [],
            },
          },
        ],
      }),
    ),
  );
  const { user } = mountAt('/members/mem-1');
  await user.click(await screen.findByText('Show all HubSpot fields'));
  const title = (await screen.findByText('VP Partnerships')).closest('div') as HTMLElement;
  expect(within(title).getByText('HubSpot · 21 Jul')).toBeVisible();
  const company = screen.getByText('Hubspotted Ltd').closest('div') as HTMLElement;
  expect(within(company).getByText('HubSpot · 3 Sep')).toBeVisible();
});
it('preserves the personal-data gate without showing denied assertions', async () => {
  server.use(
    http.get('/v1/crm', () =>
      HttpResponse.json(
        { error: { code: 'FORBIDDEN', message: 'Personal data is disabled' } },
        { status: 403 },
      ),
    ),
  );
  const { user } = mountAt('/members/mem-1');
  await user.click(await screen.findByText('Show all HubSpot fields'));
  expect(await screen.findByRole('alert')).toHaveTextContent('Personal data is disabled');
  expect(screen.queryByText('HubSpot · 3 Sep')).not.toBeInTheDocument();
});

/*
 * A CRM value is shown, not resolved. With an observed title and a
 * different HubSpot one, the Profile card keeps the observed value in its
 * own row with its own provenance, and the HubSpot value is a separate row
 * after it — never the headline, never a replacement.
 */
it('shows a differing CRM value beside the observed one, observed first', async () => {
  server.use(
    http.get('/v1/crm', () =>
      HttpResponse.json({
        records: [
          {
            id: 'differs',
            externalId: '11',
            connectionId: 'crm',
            source: 'hubspot',
            objectType: 'contact',
            sourceUpdatedAt: '2026-09-03T12:00:00Z',
            fetchedAt: '2026-09-04T12:00:00Z',
            data: {
              properties: { title: 'VP Partnerships' },
              propertySources: {},
              companyIds: [],
              missingProperties: [],
            },
          },
        ],
      }),
    ),
  );
  const { user } = mountAt('/members/mem-1');
  const disclosure = await screen.findByText('Show all HubSpot fields');
  const profile = disclosure.closest('section') as HTMLElement;
  expect(within(profile).getByRole('heading', { name: 'Profile' })).toBeVisible();
  await user.click(disclosure);
  const crm = await within(profile).findByText('VP Partnerships');
  const observed = within(profile).getByText('Staff Engineer');
  within(profile).getAllByText('Source', { exact: true })[1]?.focus();
  expect(await screen.findByText('GitHub bio, newer than Slack')).toBeVisible();
  expect(within(profile).getByText('HubSpot · 3 Sep')).toBeVisible();
  expect(observed.compareDocumentPosition(crm) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(observed.closest('div')).not.toBe(crm.closest('div'));
  // The page headline still reads from survivorship, not from HubSpot.
  expect(screen.queryByRole('heading', { name: /VP Partnerships/ })).toBeNull();
  expect(screen.getAllByText(/Staff Engineer/).length).toBeGreaterThan(1);
});

it('offers no HubSpot fields without a HubSpot connection (F-members-17)', async () => {
  const { SOURCE_FIXTURES } = await import('./source-fixtures.js');
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: SOURCE_FIXTURES.filter((c) => c.connector !== 'piece:hubspot'),
      }),
    ),
  );
  mountAt('/members/mem-1');
  await screen.findByRole('heading', { name: 'Priya Raghunathan', level: 1 });
  await screen.findByText('Profile');
  expect(screen.queryByText(/Show all HubSpot fields/)).toBeNull();
});
