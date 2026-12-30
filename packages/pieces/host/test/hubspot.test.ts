import type { ConnectorContext } from '@ocmgr/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PIECE_JOB_ADMISSION_MS, PIECE_WEBHOOK_READ_DEADLINE_MS } from '../src/capacity.js';
import { pieceMapping } from '../src/catalogue.js';
import { createPieceConnector, type PieceConfig, type PieceRuntime } from '../src/connector.js';
import { mapHubSpotRecords, pollHubSpot } from '../src/hubspot.js';
import { PieceCapacityError } from '../src/runtime.js';

const mapping = pieceMapping('hubspot');
const now = '2026-09-12T12:00:00.000Z';
const ctx: ConnectorContext<PieceConfig> = {
  connectionId: 'c',
  ingestRunId: 'r',
  config: { enabled: true, hubspotPortalId: '123' },
  credentials: { access_token: 'secret' },
  now: () => now,
};
const contact = {
  id: '1',
  updatedAt: '2026-09-11T12:00:00.000Z',
  properties: {
    email: 'ada@example.com',
    firstname: 'Ada',
    lastname: 'Lovelace',
    jobtitle: 'Engineer',
    city: 'London',
    hs_role: 'engineering',
    hs_seniority: 'senior',
    hs_linkedin_url: 'https://linkedin.com/in/ada',
  },
  propertiesWithHistory: {
    jobtitle: [
      { value: 'Engineer', timestamp: '2026-09-10T12:00:00.000Z', sourceType: 'INTEGRATION' },
    ],
  },
  associations: { companies: { results: [{ id: '9' }] } },
};
const company = {
  id: '9',
  updatedAt: '2026-09-11T12:00:00.000Z',
  properties: {
    name: 'Acme',
    domain: 'https://www.acme.com',
    numberofemployees: '25',
    industry: 'SOFTWARE',
  },
};
describe('HubSpot field states', () => {
  it('keeps observation times and validation local to each version of a contact', () => {
    const updated = {
      ...contact,
      updatedAt: now,
      properties: { email: 'not an address', jobtitle: 'Manager' },
    };
    const map = (rows: unknown) => mapHubSpotRecords(mapping, 'contact', rows, ctx);
    for (const rows of [
      [contact, updated],
      [updated, contact],
    ]) {
      const batch = map(rows);
      const separate = rows.map(map);
      expect(batch.fragments).toEqual(separate.flatMap((p) => p.fragments));
      expect(batch.crmAssertions).toEqual(separate.flatMap((p) => p.crmAssertions));
      expect(batch.fragments.find((f) => f.value === 'Manager')?.observedAt).toBe(now);
      expect(batch.crmAssertions?.[rows.indexOf(updated)]?.fieldStates?.email).toMatchObject({
        state: 'UNAVAILABLE',
        reason: 'invalid',
      });
    }
  });

  it('validates each name component before using the joined name as evidence', () => {
    const p = mapHubSpotRecords(
      mapping,
      'contact',
      { ...contact, properties: { firstname: 'N/A', lastname: 'Lee' } },
      ctx,
    );
    expect(p.fragments).toMatchObject([{ field: 'name', value: 'Lee' }]);
    expect(p.crmAssertions?.[0]?.fieldStates).toMatchObject({
      firstName: { state: 'UNAVAILABLE', reason: 'invalid' },
      lastName: { state: 'VALUE' },
    });
  });

  it.each([
    ['Na', 'Chen', 'Na Chen', 'VALUE', 'VALUE'],
    ['Hyun', ' Na ', 'Hyun Na', 'VALUE', 'VALUE'],
    ['Na', 'N/A', undefined, 'UNAVAILABLE', 'UNAVAILABLE'],
    ['NA', 'Chen', 'Chen', 'UNAVAILABLE', 'VALUE'],
  ])('reports the parts of %s %s the way the name used them', (first, last, name, a, b) => {
    const p = mapHubSpotRecords(
      mapping,
      'contact',
      { ...contact, properties: { firstname: first, lastname: last } },
      ctx,
    );
    expect(p.fragments.map((f) => f.value)).toEqual(name === undefined ? [] : [name]);
    expect(p.crmAssertions?.[0]?.fieldStates).toMatchObject({
      firstName: { state: a },
      lastName: { state: b },
    });
  });

  it('uses the same clear for field state and provenance and ignores superseded blanks', () => {
    const old = { value: '', timestamp: contact.updatedAt, sourceType: 'IMPORT' };
    const recent = { value: ' \t', timestamp: now, sourceType: 'CRM_UI' };
    const fact = mapHubSpotRecords(
      mapping,
      'contact',
      {
        id: '1',
        properties: { jobtitle: null },
        propertiesWithHistory: {
          jobtitle: [old, recent],
          city: [{ ...recent, value: 'London' }, old],
        },
      },
      ctx,
    ).crmAssertions?.[0];
    expect(fact?.fieldStates?.title).toMatchObject({ state: 'CLEARED', propertyUpdatedAt: now });
    expect(fact?.propertySources.title).toMatchObject({ sourceType: 'CRM_UI', updatedAt: now });
    expect(fact?.fieldStates?.city?.reason).toBe('omitted');
    expect(fact?.propertySources.city).toMatchObject({ sourceType: null, updatedAt: null });
  });

  it('normalizes a padded bare domain like the corresponding URL', () => {
    const p = mapHubSpotRecords(
      mapping,
      'company',
      { ...company, properties: { domain: '  WWW.Acme.COM\u00a0' } },
      ctx,
    );
    expect(p.crmAssertions?.[0]?.properties.domain).toBe('acme.com');
    expect(p.crmAssertions?.[0]?.fieldStates?.domain?.state).toBe('VALUE');
  });

  const stateOf = (row: object, key: string, kind: 'contact' | 'company' = 'contact') =>
    mapHubSpotRecords(mapping, kind, { ...contact, ...row }, ctx).crmAssertions?.[0]?.fieldStates?.[
      key
    ];
  const withProperties = (extra: Record<string, string | null>) => ({
    properties: { ...contact.properties, ...extra },
  });
  it('recognises a clear after a value within one millisecond of property history', () => {
    const updatedAt = '2026-09-11T10:00:00.000002Z';
    const row = {
      id: '1',
      updatedAt,
      properties: {},
      propertiesWithHistory: {
        jobtitle: [
          { value: 'Engineer', timestamp: '2026-09-11T10:00:00.000001Z' },
          { value: '', timestamp: updatedAt },
        ],
      },
    };
    const fact = mapHubSpotRecords(mapping, 'contact', row, ctx).crmAssertions?.[0];
    expect(fact?.fieldStates?.title).toMatchObject({
      state: 'CLEARED',
      propertyUpdatedAt: updatedAt,
    });
    expect(fact?.sourceUpdatedAt).toBe(updatedAt);
  });
  it('an explicit null or blank is a clear, with the property timestamp when it has one', () => {
    expect(
      stateOf({ ...withProperties({ email: null }), propertiesWithHistory: undefined }, 'email'),
    ).toMatchObject({ state: 'CLEARED', property: 'email', reason: null });
    expect(
      stateOf(
        {
          ...withProperties({ jobtitle: '' }),
          propertiesWithHistory: {
            jobtitle: [
              { value: '', timestamp: '2026-09-11T10:00:00Z' },
              { value: 'Engineer', timestamp: '2026-09-01T10:00:00Z' },
            ],
          },
        },
        'title',
      ),
    ).toMatchObject({ state: 'CLEARED', propertyUpdatedAt: '2026-09-11T10:00:00.000Z' });
    expect(
      stateOf({ ...withProperties({ email: '   ' }), propertiesWithHistory: undefined }, 'email')
        ?.state,
    ).toBe('CLEARED');
  });
  it('returns null for blank facts without losing the source of a clear or inventing one', () => {
    const row = {
      ...contact,
      ...withProperties({ jobtitle: '', city: '  ', company: ' Fern QA Labs ' }),
      propertiesWithHistory: {
        jobtitle: [{ value: '', timestamp: now, sourceType: 'CRM_UI' }],
      },
    };
    const fact = mapHubSpotRecords(mapping, 'contact', row, ctx).crmAssertions?.[0];
    expect(fact?.properties).toMatchObject({ title: null, city: null, company: ' Fern QA Labs ' });
    expect(fact?.propertySources.title).toEqual({
      property: 'jobtitle',
      updatedAt: now,
      sourceType: 'CRM_UI',
    });
    expect(fact?.fieldStates?.title?.state).toBe('CLEARED');
    expect(fact?.fieldStates?.city?.reason).toBe('never_set');
    expect(fact?.missingProperties).not.toContain('jobtitle');
  });
  it('keeps blank company domains distinct from invalid URLs', () => {
    const fact = mapHubSpotRecords(
      mapping,
      'company',
      {
        ...company,
        properties: { domain: '  ', numberofemployees: '0' },
      },
      ctx,
    ).crmAssertions?.[0];
    expect(fact?.properties).toMatchObject({ domain: null, employees: '0' });
    expect(fact?.fieldStates?.domain?.state).toBe('CLEARED');
  });
  it('rejects a URL with no company hostname instead of recording a null VALUE', () => {
    const record = mapHubSpotRecords(
      mapping,
      'company',
      { ...company, properties: { domain: 'file:///no-host' } },
      ctx,
    ).crmAssertions?.[0];
    expect(record?.properties.domain).toBeNull();
    expect(record?.fieldStates?.domain).toMatchObject({ state: 'UNAVAILABLE', reason: 'invalid' });
  });
  it('a property history clear counts even when the current read leaves the property out', () => {
    const { email: _email, ...rest } = contact.properties;
    expect(
      stateOf(
        {
          properties: rest,
          propertiesWithHistory: {
            email: [{ value: '', timestamp: '2026-09-11T10:00:00Z' }],
          },
        },
        'email',
      ),
    ).toMatchObject({ state: 'CLEARED', propertyUpdatedAt: '2026-09-11T10:00:00.000Z' });
  });
  it('an omitted or denied property is unavailable, not a clear', () => {
    const { email: _email, ...rest } = contact.properties;
    expect(stateOf({ properties: rest }, 'email')).toMatchObject({
      state: 'UNAVAILABLE',
      reason: 'omitted',
    });
    expect(
      stateOf(
        {
          properties: rest,
          propertiesWithHistory: {
            email: [{ value: 'ada@example.com', timestamp: '2026-09-11T10:00:00Z' }],
          },
        },
        'email',
      ),
    ).toMatchObject({ state: 'UNAVAILABLE', reason: 'omitted' });
  });
  it('a blank property that has never held a value has nothing to clear', () => {
    expect(stateOf(withProperties({ city: null }), 'city')).toMatchObject({
      state: 'UNAVAILABLE',
      reason: 'never_set',
    });
  });
  it('a value normalisation refused is unavailable, not a clear', () => {
    expect(stateOf(withProperties({ email: 'not an address' }), 'email')).toMatchObject({
      state: 'UNAVAILABLE',
      reason: 'invalid',
    });
    expect(
      stateOf({ ...company, properties: { domain: 'http://[bad' } }, 'domain', 'company'),
    ).toMatchObject({ state: 'UNAVAILABLE', reason: 'invalid' });
  });
  it('an archived record says nothing about any field', () => {
    expect(
      stateOf(
        { ...withProperties({ email: null }), archived: true, propertiesWithHistory: undefined },
        'email',
      ),
    ).toMatchObject({ state: 'UNAVAILABLE', reason: 'archived' });
  });
  it('a value is a value, dated by when the property took it', () => {
    expect(stateOf({}, 'title')).toMatchObject({
      state: 'VALUE',
      propertyUpdatedAt: '2026-09-10T12:00:00.000Z',
    });
  });
  it('a denied or failed read yields no assertion at all', async () => {
    for (const status of [403, 500]) {
      const runtime: PieceRuntime = {
        invoke: async (_m, input) => ({
          ok: true,
          result: { status, body: { message: 'denied' } },
          store: input.store,
        }),
      };
      await expect(
        pollHubSpot(
          mapping,
          { ...ctx, pieceStore: { 'hubspot:lastFull': Date.parse(now) } },
          runtime,
        ),
      ).rejects.toThrow(/HubSpot read failed/);
    }
    // Hydration failing after a successful search fails the page, not one contact.
    const hydration: PieceRuntime = {
      invoke: async (_m, input) => {
        const path = String((input.propsValue.url as { url: string }).url);
        return {
          ok: true,
          result: path.endsWith('/search')
            ? { status: 200, body: { results: [{ id: '1' }], total: 1 } }
            : { status: 403, body: {} },
          store: input.store,
        };
      },
    };
    await expect(
      pollHubSpot(
        mapping,
        { ...ctx, pieceStore: { 'hubspot:lastFull': Date.parse(now) } },
        hydration,
      ),
    ).rejects.toThrow(/HubSpot read failed/);
  });
});
describe('HubSpot enrichment readback', () => {
  it('normalizes duplicate company labels and provider order into one stable association set', () => {
    const withCompanies = (ids: string[]) => ({
      ...contact,
      associations: { companies: { results: ids.map((id) => ({ id })) } },
    });
    const first = mapHubSpotRecords(mapping, 'contact', withCompanies(['9', '10', '9']), ctx);
    const repeat = mapHubSpotRecords(mapping, 'contact', withCompanies(['10', '9', '10']), ctx);
    expect(first.crmAssertions?.[0]?.companyIds).toEqual(['10', '9']);
    expect(repeat.crmAssertions).toEqual(first.crmAssertions);
    expect(first.activities).toEqual([]);
  });

  it('pages contacts and companies within the property-history limit', async () => {
    const calls: Array<{ path: string; after: unknown }> = [];
    const connector = createPieceConnector(mapping, {
      invoke: async (_m, input) => {
        const path = (input.propsValue.url as { url: string }).url;
        const query = input.propsValue.queryParams as Record<string, unknown>;
        // The live API rejects 100 even when the account holds fewer records.
        if (Number(query.limit) > 50 && query.propertiesWithHistory)
          return { ok: false, error: 'http', httpStatus: 400 };
        expect(query.propertiesWithHistory).toBeTruthy();
        calls.push({ path, after: query.after });
        return {
          ok: true,
          result: {
            status: 200,
            body: {
              results: [path.endsWith('/contacts') ? contact : company],
              ...(query.after === undefined ? { paging: { next: { after: 'next-page' } } } : {}),
            },
          },
          store: input.store,
        };
      },
    });
    const first = await connector.backfill(ctx, null);
    const second = await connector.backfill(ctx, first.nextCursor);
    const third = await connector.backfill(ctx, second.nextCursor);
    const fourth = await connector.backfill(ctx, third.nextCursor);
    expect(first.crmAssertions?.[0]?.objectType).toBe('contact');
    expect(third.crmAssertions?.[0]?.objectType).toBe('company');
    expect(fourth.nextCursor).toBeNull();
    expect(calls).toEqual([
      { path: '/crm/v3/objects/contacts', after: undefined },
      { path: '/crm/v3/objects/contacts', after: 'next-page' },
      { path: '/crm/v3/objects/companies', after: undefined },
      { path: '/crm/v3/objects/companies', after: 'next-page' },
    ]);
  });
  it('maps configurable source properties and preserves provenance without claiming Breeze verification', () => {
    const page = mapHubSpotRecords(mapping, 'contact', contact, ctx);
    expect(page.fragments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: 'location_city', value: 'London', verified: false }),
      ]),
    );
    expect(page.crmAssertions?.[0]).toMatchObject({
      companyIds: ['9'],
      properties: { role: 'engineering', seniority: 'senior' },
      propertySources: {
        title: { sourceType: 'INTEGRATION', updatedAt: '2026-09-10T12:00:00.000Z' },
      },
    });
    expect(page.activities).toEqual([]);
    const custom = mapHubSpotRecords(
      mapping,
      'contact',
      { ...contact, properties: { ...contact.properties, my_role: 'Developer advocate' } },
      { ...ctx, config: { enabled: true, hubspotProperties: { contact: { role: 'my_role' } } } },
    );
    expect(custom.crmAssertions?.[0]?.properties.role).toBe('Developer advocate');
    const org = mapHubSpotRecords(mapping, 'company', company, ctx);
    expect(org.fragments).toEqual([]);
    expect(org.crmAssertions?.[0]?.properties).toMatchObject({
      domain: 'acme.com',
      employees: '25',
    });
  });
  it('hydrates company webhook records separately and rejects cross-account or unsupported events', async () => {
    const paths: string[] = [];
    const runtime: PieceRuntime = {
      invoke: async (_m, input) => {
        paths.push(String((input.propsValue.url as { url: string }).url));
        return { ok: true, result: { status: 200, body: company }, store: input.store };
      },
    };
    const connector = createPieceConnector(mapping, runtime);
    const req = (payload: unknown) => ({
      method: 'POST',
      url: 'https://ocmgr.test/webhooks/piece/c/key',
      headers: {},
      rawBody: JSON.stringify(payload),
    });
    const page = await connector.handleWebhook?.(
      { ...ctx, webhookVerified: true },
      req([{ objectId: 9, portalId: 123, subscriptionType: 'company.propertyChange' }]),
    );
    expect(paths).toEqual(['/crm/v3/objects/companies/9']);
    expect(page?.fragments).toEqual([]);
    expect(page?.crmAssertions?.[0]?.objectType).toBe('company');
    await expect(
      connector.handleWebhook?.(
        { ...ctx, webhookVerified: true },
        req([{ objectId: 9, portalId: 999, subscriptionType: 'company.propertyChange' }]),
      ),
    ).rejects.toThrow('another portal');
    await expect(
      connector.handleWebhook?.(
        { ...ctx, webhookVerified: true },
        req([{ objectId: 9, portalId: 123, subscriptionType: 'company.merge' }]),
      ),
    ).rejects.toThrow('Unsupported');
  });
  it('hydrates the contact for association changes in either direction', async () => {
    const paths: string[] = [];
    const connector = createPieceConnector(mapping, {
      invoke: async (_m, input) => {
        paths.push(String((input.propsValue.url as { url: string }).url));
        return { ok: true, result: { status: 200, body: contact }, store: input.store };
      },
    });
    await connector.handleWebhook?.(
      { ...ctx, webhookVerified: true },
      {
        method: 'POST',
        url: 'https://ocmgr.test/webhooks/piece/c/key',
        headers: {},
        rawBody: JSON.stringify([
          {
            portalId: 123,
            subscriptionType: 'contact.associationChange',
            fromObjectId: 1,
            toObjectId: 9,
            associationType: 'CONTACT_TO_COMPANY',
          },
          {
            portalId: 123,
            subscriptionType: 'company.associationChange',
            fromObjectId: 9,
            toObjectId: 1,
            associationType: 'COMPANY_TO_CONTACT',
          },
        ]),
      },
    );
    expect(paths).toEqual(['/crm/v3/objects/contacts/1']);
  });
  describe('mixed association webhook batches', () => {
    const event = (associationType: string | undefined, portalId = 123) => ({
      portalId,
      subscriptionType: 'contact.associationChange',
      fromObjectId: 1,
      toObjectId: 9,
      associationType,
    });
    const request = (events: unknown[]) => ({
      method: 'POST',
      url: 'https://ocmgr.test/webhooks/piece/c/key',
      headers: {},
      rawBody: JSON.stringify(events),
    });
    const fixture = () => {
      const paths: string[] = [];
      const connector = createPieceConnector(mapping, {
        invoke: async (_m, input) => {
          const path = String((input.propsValue.url as { url: string }).url);
          paths.push(path);
          return {
            ok: true,
            result: { status: 200, body: path.includes('/companies/') ? company : contact },
            store: input.store,
          };
        },
      });
      return { paths, connector };
    };

    it('refreshes relevant contacts and companies around unrelated associations', async () => {
      const { connector, paths } = fixture();
      const page = await connector.handleWebhook?.(
        { ...ctx, webhookVerified: true },
        request([
          event('CONTACT_TO_DEAL'),
          { objectId: 1, portalId: 123, subscriptionType: 'contact.propertyChange' },
          event('CONTACT_TO_COMPANY'),
          event('CONTACT_TO_CONTACT'),
          { objectId: 9, portalId: 123, subscriptionType: 'company.creation' },
          { ...event('COMPANY_TO_TICKET'), subscriptionType: 'company.associationChange' },
        ]),
      );
      expect(paths).toEqual(['/crm/v3/objects/contacts/1', '/crm/v3/objects/companies/9']);
      expect(page?.crmAssertions?.map((row) => row.objectType)).toEqual(['contact', 'company']);
      expect(page?.fragments.length).toBeGreaterThan(0);
      expect(new Set(page?.fragments.map((fragment) => fragment.externalId))).toEqual(
        new Set(['id:1']),
      );
      expect(page?.activities).toEqual([]);
    });

    it('returns an empty successful page for unrelated-only batches without CRM reads', async () => {
      const { connector, paths } = fixture();
      const page = await connector.handleWebhook?.(
        { ...ctx, webhookVerified: true, pieceStore: { checkpoint: 'preserved' } },
        request([event('CONTACT_TO_TICKET'), event('CONTACT_TO_CONTACT')]),
      );
      expect(paths).toEqual([]);
      expect(page).toMatchObject({
        fragments: [],
        activities: [],
        crmAssertions: [],
        nextCursor: null,
        pieceStore: { checkpoint: 'preserved' },
      });
      expect(page?.providerEventId).toMatch(/^[a-f0-9]{64}$/);
    });

    it.each([999, undefined])(
      'checks portal binding before ignoring events from %s',
      async (portalId) => {
        const { connector, paths } = fixture();
        await expect(
          connector.handleWebhook?.(
            { ...ctx, webhookVerified: true },
            request([{ ...event('CONTACT_TO_DEAL'), portalId }]),
          ),
        ).rejects.toThrow('another portal');
        expect(paths).toEqual([]);
      },
    );

    it.each([undefined, '', 'CONTACT_TO_UNKNOWN'])(
      'still rejects unrecognized association type %s',
      async (type) => {
        const { connector, paths } = fixture();
        await expect(
          connector.handleWebhook?.({ ...ctx, webhookVerified: true }, request([event(type)])),
        ).rejects.toThrow('Unsupported HubSpot association type');
        expect(paths).toEqual([]);
      },
    );

    it('does not bypass authentication, enablement, or the unsupported mutation guard', async () => {
      const { connector, paths } = fixture();
      const payload = request([event('CONTACT_TO_DEAL')]);
      await expect(connector.handleWebhook?.(ctx, payload)).rejects.toThrow(
        'authenticated gateway',
      );
      await expect(
        connector.handleWebhook?.(
          { ...ctx, config: { ...ctx.config, enabled: false }, webhookVerified: true },
          payload,
        ),
      ).rejects.toThrow('authenticated gateway');
      await expect(
        connector.handleWebhook?.(
          { ...ctx, webhookVerified: true },
          request([{ ...event('CONTACT_TO_DEAL'), subscriptionType: 'contact.deletion' }]),
        ),
      ).rejects.toThrow('Unsupported HubSpot webhook type');
      expect(paths).toEqual([]);
    });
  });

  it('uses keyset search and commits no cursor on rate limit or repeated IDs', async () => {
    const calls: Record<string, unknown>[] = [];
    const store = {
      'hubspot:lastFull': Date.parse(now),
      'hubspot:watermark': Date.parse(now) - 3600000,
    };
    const runtime: PieceRuntime = {
      invoke: async (_m, input) => {
        calls.push(input.propsValue);
        const path = (input.propsValue.url as { url: string }).url;
        return {
          ok: true,
          result: {
            status: 200,
            body: path.endsWith('/search') ? { results: [{ id: '1' }], total: 10001 } : contact,
          },
          store: input.store,
        };
      },
    };
    const first = await pollHubSpot(mapping, { ...ctx, pieceStore: store }, runtime);
    expect(first.complete).toBe(false);
    expect(first.store['hubspot:poll']).toMatchObject({ lastId: '1', kind: 'contact' });
    expect(calls[0]).toMatchObject({
      method: 'POST',
      body: { data: { sorts: [{ propertyName: 'hs_object_id', direction: 'ASCENDING' }] } },
    });
    await expect(
      pollHubSpot(mapping, { ...ctx, pieceStore: first.store }, runtime),
    ).rejects.toThrow('advance');
    await expect(
      pollHubSpot(
        mapping,
        { ...ctx, pieceStore: store },
        { invoke: async () => ({ ok: false, error: 'rate_limit', retryAfterSeconds: 90 }) },
      ),
    ).rejects.toMatchObject({ retryAfterSeconds: 90 });
  });
  it('pages full reconciliation and keeps unrelated durable state', async () => {
    const runtime: PieceRuntime = {
      invoke: async (_m, input) => ({
        ok: true,
        result: { status: 200, body: { results: [] } },
        store: input.store,
      }),
    };
    const first = await pollHubSpot(
      mapping,
      { ...ctx, pieceStore: { receipt: 'preserve' } },
      runtime,
    );
    expect(first.store['hubspot:fullCursor']).toEqual({ step: 1 });
    const second = await pollHubSpot(mapping, { ...ctx, pieceStore: first.store }, runtime);
    expect(second.complete).toBe(true);
    expect(second.store.receipt).toBe('preserve');
  });
  it('finishes paginated contact-company associations without following vendor URLs', async () => {
    let calls = 0;
    const connector = createPieceConnector(mapping, {
      invoke: async (_m, input) => {
        calls++;
        const path = (input.propsValue.url as { url: string }).url;
        const body = path.includes('/associations/')
          ? {
              results: [{ toObjectId: 9 }],
              ...(calls === 2
                ? { paging: { next: { after: '2', link: 'https://attacker.test' } } }
                : {}),
            }
          : {
              results: [
                {
                  ...contact,
                  associations: { companies: { results: [], paging: { next: { after: '1' } } } },
                },
              ],
            };
        return { ok: true, result: { status: 200, body }, store: input.store };
      },
    });
    const page = await connector.backfill(ctx, null);
    expect(page.crmAssertions?.[0]?.companyIds).toEqual(['9']);
    expect(calls).toBe(3);
  });
});

describe('a job budget shared by every call it makes', () => {
  afterEach(() => vi.restoreAllMocks());
  const realNow = Date.now();
  const skewed = () => {
    let skew = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => realNow + skew);
    return (ms: number) => {
      skew = ms;
    };
  };

  it('stops a many-call page at the deadline rather than running past the job expiry', async () => {
    const advance = skewed();
    const paths: string[] = [];
    const runtime: PieceRuntime = {
      invoke: async (_m, input) => {
        const path = String((input.propsValue.url as { url: string }).url);
        paths.push(path);
        // Each hydrate waits a long way behind other tenants' reads.
        advance((paths.length * PIECE_JOB_ADMISSION_MS) / 3);
        return {
          ok: true,
          result: {
            status: 200,
            body: path.endsWith('/search')
              ? {
                  results: Array.from({ length: 25 }, (_, i) => ({ id: String(i + 1) })),
                  total: 25,
                }
              : contact,
          },
          store: input.store,
        };
      },
    };
    await expect(
      pollHubSpot(
        mapping,
        {
          ...ctx,
          pieceStore: {
            'hubspot:lastFull': Date.parse(now),
            'hubspot:watermark': Date.parse(now) - 3600000,
          },
          pieceAdmissionDeadline: realNow + PIECE_JOB_ADMISSION_MS,
        },
        runtime,
      ),
    ).rejects.toBeInstanceOf(PieceCapacityError);
    expect(paths).toHaveLength(3);
  });

  it('gives a webhook read a deadline and budget that fit its 300-second job', async () => {
    const advance = skewed();
    const timeouts: number[] = [];
    const connector = createPieceConnector(mapping, {
      invoke: async (_m, input, timeoutMs) => {
        timeouts.push(timeoutMs);
        advance(181_000);
        return { ok: true, result: { status: 200, body: company }, store: input.store };
      },
    });
    await expect(
      connector.handleWebhook?.(
        { ...ctx, webhookVerified: true },
        {
          method: 'POST',
          url: 'https://ocmgr.test/webhooks/piece/c/key',
          headers: {},
          rawBody: JSON.stringify(
            [9, 10].map((objectId) => ({
              objectId,
              portalId: 123,
              subscriptionType: 'company.propertyChange',
            })),
          ),
        },
      ),
    ).rejects.toBeInstanceOf(PieceCapacityError);
    expect(timeouts).toEqual([PIECE_WEBHOOK_READ_DEADLINE_MS]);
  });
});
