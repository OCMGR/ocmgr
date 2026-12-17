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
  const summary = await screen.findByText('Show HubSpot fields');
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
    const disclosure = await screen.findByText(
      objectType === 'contact' ? 'Show HubSpot fields' : 'Show all HubSpot fields',
    );
    expect(reads).toBe(0);
    expect(screen.queryByText(value)).not.toBeInTheDocument();
    await user.click(disclosure);
    const modeled = await screen.findByText(value);
    expect(modeled.closest('details')).toBeNull();
    if (objectType === 'contact') {
      expect(screen.getByText('Contact updated 3 Sept 2026')).toBeVisible();
      expect(screen.getByText('Unmodeled campaign')).toBeVisible();
      await user.click(screen.getByText('View all 2 HubSpot fields'));
      const dialog = within(screen.getByRole('dialog', { name: 'HubSpot fields' }));
      expect(dialog.getByText(value)).toBeVisible();
      expect(dialog.getByText('Unmodeled campaign')).toBeVisible();
      await user.keyboard('{Escape}');
      expect(modeled).toBeVisible();
      return;
    }
    expect(screen.getByText('HubSpot · 3 Sep')).toBeVisible();
    expect(screen.getByText('Unmodeled campaign').closest('details')).not.toBeNull();
    const summary = await screen.findByText('Show all HubSpot fields (2)');
    await user.click(summary);
    expect(modeled).toBeVisible();
    expect(screen.getByText('Unmodeled campaign')).not.toBeVisible();
  },
);
it('dates each property in the sheet by when that property changed, not when the record did', async () => {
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
  await user.click(await screen.findByText('Show HubSpot fields'));
  await user.click(await screen.findByText('View all 2 HubSpot fields'));
  const detail = within(screen.getByRole('dialog'));
  await user.click(detail.getByText('Property names and sources'));
  expect(detail.getByText(/jobtitle.*21 Jul 2026/)).toBeVisible();
  expect(detail.getByText(/company.*3 Sept 2026/)).toBeVisible();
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
  await user.click(await screen.findByText('Show HubSpot fields'));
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
  const disclosure = await screen.findByText('Show HubSpot fields');
  const profile = disclosure.closest('section') as HTMLElement;
  expect(within(profile).getByRole('heading', { name: 'Profile' })).toBeVisible();
  await user.click(disclosure);
  const crm = await within(profile).findByText('VP Partnerships');
  const observed = within(profile).getByText('Staff Engineer');
  await user.click(within(profile).getByText('Profile sources'));
  expect(await screen.findByText('GitHub bio, newer than Slack')).toBeVisible();
  expect(within(profile).getByText('Contact updated 3 Sept 2026')).toBeVisible();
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
  expect(screen.queryByText(/Show HubSpot fields/)).toBeNull();
});

it('keeps matching facts in the sheet and separates the associated company from the profile', async () => {
  const record = { connectionId: 'crm', source: 'hubspot', fetchedAt: '2026-12-17T10:00:00Z' };
  const data = {
    companyIds: [],
    missingProperties: [],
    propertySources: {},
    hubspotPortalId: '777',
  };
  server.use(
    http.get('/v1/crm', () =>
      HttpResponse.json({
        records: [
          {
            ...record,
            id: 'a',
            objectType: 'company',
            externalId: '42',
            data: {
              ...data,
              properties: {
                name: 'Lattice',
                industry: 'BIOTECHNOLOGY',
                employees: '247',
                city: 'Edinburgh',
                state: 'Scotland',
                country: 'United Kingdom',
                website: 'example.test',
                domain: 'example.test',
                linkedin: 'https://linkedin.com/company/lattice',
              },
            },
          },
          {
            ...record,
            id: 'b',
            objectType: 'contact',
            externalId: '17',
            data: {
              ...data,
              companyIds: ['42'],
              properties: {
                firstName: 'Priya',
                lastName: 'Raghunathan',
                title: 'Staff Engineer',
                company: 'Lattice',
                email: 'p***@lattice.com',
                role: 'marketing',
                subRole: 'brand_marketing',
                seniority: 'director',
                city: 'Bristol',
                state: 'England',
                country: 'United Kingdom',
                linkedin: 'https://linkedin.com/in/priya',
                bio: null,
              },
            },
          },
        ],
      }),
    ),
  );
  const { user } = mountAt('/members/mem-1');
  const load = await screen.findByText('Show HubSpot fields');
  const profile = within(load.closest('section') as HTMLElement);
  await user.click(load);
  const view = await profile.findByText('View all 21 HubSpot fields');
  expect(profile.getAllByText('Staff Engineer')).toHaveLength(1);
  // A masked HubSpot address cannot be shown to match the profile's.
  expect(profile.getAllByText('p***@lattice.com')).toHaveLength(2);
  expect(profile.queryByText('First name')).toBeNull();
  expect(profile.getByText('Brand marketing')).toBeVisible();
  expect(profile.getByText('Biotechnology')).toBeVisible();
  expect(profile.getByText('Edinburgh, Scotland')).toBeVisible();
  await user.click(view);
  const detail = within(screen.getByRole('dialog', { name: 'HubSpot fields' }));
  expect(detail.getByText('Priya')).toBeVisible();
  expect(detail.getByText('Staff Engineer')).toBeVisible();
  expect(detail.getByText('p***@lattice.com')).toBeVisible();
  expect(detail.getByRole('link', { name: 'Open contact' })).toHaveAttribute(
    'href',
    'https://app.hubspot.com/contacts/777/record/0-1/17',
  );
  expect(detail.getByRole('link', { name: 'Open company' })).toHaveAttribute(
    'href',
    'https://app.hubspot.com/contacts/777/record/0-2/42',
  );
  expect(detail.getByText('Scotland')).toBeVisible();
  expect(detail.getByText('England')).toBeVisible();
  expect(detail.queryByText('Bio')).toBeNull();
  const lastSource = detail.getAllByText('Property names and sources').at(-1);
  const close = detail.getByRole('button', { name: 'Close dialog' });
  close.focus();
  await user.tab({ shift: true });
  expect(lastSource).toHaveFocus();
  await user.tab();
  expect(close).toHaveFocus();
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(view).toHaveFocus();
});

it('never treats a masked HubSpot address as matching, and compares revealed ones exactly', async () => {
  const contact = (id: string, address: string, unmasked: boolean) => ({
    id,
    connectionId: 'crm',
    objectType: 'contact',
    externalId: id,
    source: 'hubspot',
    fetchedAt: '2026-12-17T10:00:00Z',
    data: {
      properties: { email: unmasked ? address : `${address[0]}***@lattice.com` },
      propertySources: {},
      companyIds: [],
      missingProperties: [],
    },
  });
  server.use(
    http.get('/v1/crm', ({ request }) => {
      const unmasked = new URL(request.url).searchParams.get('unmask') === 'emails';
      return HttpResponse.json({
        records: [
          // Same mask as the profile's address, different person.
          contact('17', 'pat@lattice.com', unmasked),
          // The profile's own address, in a different case.
          contact('18', 'Priya.Raghunathan@lattice.com', unmasked),
        ],
      });
    }),
  );
  const { user } = mountAt('/members/mem-1');
  const load = await screen.findByText('Show HubSpot fields');
  const profile = within(load.closest('section') as HTMLElement);
  await user.click(load);
  await profile.findByText('Contact 18 collected 17 Dec 2026');
  expect(profile.getAllByText(/^[pP]\*\*\*@lattice\.com$/)).toHaveLength(3);
  await user.click(profile.getByRole('button', { name: 'Show addresses' }));
  expect(await profile.findByText('pat@lattice.com')).toBeVisible();
  expect(profile.queryByText('Priya.Raghunathan@lattice.com')).toBeNull();
  expect(profile.getByText('priya.raghunathan@lattice.com')).toBeVisible();
});
