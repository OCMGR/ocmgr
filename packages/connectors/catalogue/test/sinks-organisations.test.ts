/**
 * The organisation mappings and their shared constraints.
 *
 * Five claims, and each is the reason one of them is written the way it is:
 * the key is ours and is never a domain or a name; nothing is erased or merged;
 * `dissolve` is the third topic and is narrow (wider only for a one-person
 * organisation, whose name may be its person's); the personal-data gate has
 * nothing to withhold; and one package carries one pin.
 */
import { describe, expect, it } from 'vitest';
import {
  applySinkFields,
  builtinSinkDir,
  dissolveSinkFields,
  loadSinkCatalogue,
  ORGANISATION_PERSONAL_SINK_FIELDS,
  ORGANISATION_TOPICS,
  parseSinkMapping,
  SINK_ORGANISATION_SUBJECT_FIELDS,
  sampleProperties,
  sinkKeyField,
} from '../src/sinks.js';

const catalogue = loadSinkCatalogue(builtinSinkDir());
const mappings = [...catalogue.byId.values()].filter((m) => m.subject === 'organisation');
const each = mappings.map((m) => [m.id, m] as const);

/** A minimal organisation mapping, for the refusals. */
const base = `
id: probe
version: 1
subject: organisation
title: Probe
sink:
  piece: '@activepieces/piece-fixture'
  version: 1.0.0
  kind: crm
  key_property: ocmgr_organisation_id
  topics:
    - organisation.created
  actions:
    upsert:
      action: custom_api_call
      path: /companies
      body: { id: '{key}' }
samples:
  - name: one
    subject: { organisation_id: o1 }
    expect: { properties: { ocmgr_organisation_id: o1 } }
fields:
  - from: /organisation_id
    to: ocmgr_organisation_id
    when: always
`;

describe('the organisation mappings', () => {
  it('ships the organisation mappings', () => {
    expect(mappings.map((m) => m.id).sort()).toEqual([
      'bigquery-organisations',
      'google-sheets-organisations',
      'hubspot-companies',
      'postgres-organisations',
      's3-organisations',
      'salesforce-accounts',
      'snowflake-organisations',
    ]);
  });

  it.each(each)('%s: keys on the organisation id, never on a domain or a name', (id, m) => {
    expect(sinkKeyField(m.subject)).toBe('organisation_id');
    // HubSpot's own dedupe for companies is the domain and Salesforce will
    // match an Account on its name; either would re-point somebody else's
    // records on a derivation that can change its mind about which domain is
    // canonical.
    expect(m.sink.key_property, id).toMatch(/organisation_id/);
    expect(m.sink.key_property, id).not.toMatch(/domain|website/i);
    const key = m.fields.find((f) => f.from === '/organisation_id');
    expect(key?.to.toLowerCase(), `${id}: nothing writes the key`).toBe(
      m.sink.key_property.toLowerCase(),
    );
    expect(key?.when, `${id}: the key must be sent on every write`).toBe('always');
    for (const field of m.fields) {
      expect(Object.keys(SINK_ORGANISATION_SUBJECT_FIELDS), id).toContain(
        field.from.replace(/^\//, ''),
      );
    }
  });

  it.each(each)('%s: subscribes to the three topics and acts on each of them', (id, m) => {
    expect(m.sink.topics, id).toEqual([...ORGANISATION_TOPICS]);
    expect(m.sink.actions.upsert, id).toBeDefined();
    // `created` and `updated` are the upsert; `dissolved` is this.
    expect(m.sink.actions.dissolve, `${id}: nothing answers the dissolution`).toBeDefined();
    // There is no `organisation.redacted` and no `organisation.merged`: an
    // organisation is derived from its people, and erasure reaches it through
    // them.
    expect(m.sink.actions.redact, `${id}: organisations are not erased`).toBeUndefined();
    expect(m.sink.actions.merge, `${id}: organisations are not merged`).toBeUndefined();
  });

  it.each(each)(
    '%s: turns each recorded subject into exactly the properties beside it',
    (id, m) => {
      expect(m.samples.length, `${id}: a mapping nobody has seen work`).toBeGreaterThan(0);
      for (const sample of m.samples) {
        const properties = sampleProperties(m, sample);
        if (sample.expect.properties !== undefined) {
          expect(properties, `${id}: sample "${sample.name}"`).toEqual(sample.expect.properties);
        }
        for (const absent of sample.expect.absent ?? []) {
          expect(Object.keys(properties), `${id}: "${sample.name}" sends ${absent}`).not.toContain(
            absent,
          );
        }
      }
    },
  );

  it.each(each)('%s: has a recorded subject for every action it declares', (id, m) => {
    const actions = m.samples.map((s) => s.action);
    for (const which of Object.keys(m.sink.actions)) {
      expect(actions, `${id}: no ${which} sample`).toContain(which);
    }
  });

  it.each(each)('%s: dissolves narrowly — the key and the headcount, nothing else', (id, m) => {
    const sample = m.samples.find((s) => s.action === 'dissolve' && !s.personal_organisation);
    expect(sample, `${id}: no dissolve sample`).toBeDefined();
    const properties = sampleProperties(m, sample as never);
    // Two properties, both of them ours. Everything a customer's own staff
    // typed into that record is left exactly as it is.
    expect(Object.keys(properties).length, id).toBe(2);
    const members = m.fields.find((f) => f.from === '/members');
    expect(properties[members?.to as string], `${id}: the headcount is not zeroed`).toBe(0);
    const keyField = m.fields.find((f) => f.to.toLowerCase() === m.sink.key_property.toLowerCase());
    /*
     * A CRM's key property is *cleared*, so the record stops carrying our id at
     * all. A warehouse row keeps it, because a row keyed on the organisation id
     * with the key blanked is a row nothing can address or update again — the
     * one thing worse than a stale row.
     */
    expect(properties[keyField?.to as string], id).toBe(
      m.sink.kind === 'warehouse' ? '018f0000-0000-7000-8000-0000000000a1' : '',
    );
  });

  it.each(each)(
    '%s: a one-person dissolution also blanks every field that can name the person',
    (id, m) => {
      const sample = m.samples.find((s) => s.action === 'dissolve' && s.personal_organisation);
      expect(sample, `${id}: no personal dissolve sample`).toBeDefined();
      const properties = sampleProperties(m, sample as never);
      const narrow = dissolveSinkFields(m, '018f0000-0000-7000-8000-0000000000a1');
      for (const [field, value] of Object.entries(narrow)) {
        expect(properties[field], `${id}: ${field}`).toEqual(value);
      }
      const identifying = m.fields.filter(
        (f) =>
          ORGANISATION_PERSONAL_SINK_FIELDS.includes(f.from.replace(/^\//, '')) &&
          f.to.toLowerCase() !== m.sink.key_property.toLowerCase(),
      );
      expect(identifying.length, `${id}: maps no name or domain`).toBeGreaterThan(1);
      expect(Object.keys(properties).sort(), id).toEqual(
        [...Object.keys(narrow), ...identifying.map((f) => f.to)].sort(),
      );
      // The blank an erasure would write: `redact_value` where the vendor
      // refuses an empty value (a Salesforce Account's `Name`), else the kind's.
      for (const field of identifying) {
        const blank =
          field.redact_value !== undefined
            ? field.redact_value
            : m.sink.kind === 'warehouse'
              ? null
              : '';
        expect(properties[field.to], `${id}: ${field.to} is left behind`).toEqual(blank);
      }
    },
  );

  it.each(each)('%s: says the same thing with the personal-data gate either way', (id, m) => {
    /*
     * An organisation is not a person, so the gate has nothing to withhold —
     * every field is derived or counted. Worth checking rather than asserting:
     * if a personal field ever reached this vocabulary, a sink would be sending
     * it whatever the workspace had decided.
     */
    for (const spec of Object.values(SINK_ORGANISATION_SUBJECT_FIELDS)) {
      expect(spec.personal).toBe(false);
    }
    for (const sample of m.samples) {
      expect(
        applySinkFields(m, sample.subject, { includePersonalData: false }),
        `${id}: "${sample.name}" changes shape under the gate`,
      ).toEqual(applySinkFields(m, sample.subject, { includePersonalData: true }));
    }
  });

  it.each(each)('%s: carries no pin of its own, because its package already has one', (id, m) => {
    /*
     * One connection kind per package means one pin per package. Each mapping
     * names a package a *member* mapping already pins — `pieces/hubspot.yaml`
     * for HubSpot, and the member sink files for the rest. A second digest
     * beside the first is how two pins for one package come apart.
     */
    expect(m.sink.integrity, `${id} pins its package twice`).toBeUndefined();
    expect(m.sink.licence_override, id).toBeUndefined();
  });

  /**
   * Each mapping names the *same* version its package's pin is for.
   *
   * Carrying no `integrity` is only half of "one pin per package": the version
   * beside it still has to be the version that was pinned. Nothing installs an
   * organisation mapping's own `sink.version` — `sinkPieceMappings` installs
   * the representative's — so a divergence here would be silent, and the file
   * would document a release of the piece that no digest covers and nothing
   * ever loads. `sinks-mappings.test.ts`'s "never pins the same package to two
   * versions" covers member mappings; this check covers organisations.
   */
  it.each(each)('%s: names the same piece version as its package’s pin', (id, m) => {
    const representative = [...catalogue.byId.values()].find(
      (other) => other.sink.piece === m.sink.piece && other.subject === 'member',
    );
    expect(representative, `${id} names a package no member mapping pins`).toBeDefined();
    expect(m.sink.version, `${id} names a version its package is not pinned to`).toBe(
      representative?.sink.version,
    );
  });
});

describe('what an organisation mapping is refused for', () => {
  const withAction = (which: string, body: string) =>
    base.replace(
      "      body: { id: '{key}' }\n",
      `      body: { id: '{key}' }\n    ${which}:\n      action: custom_api_call\n      path: /companies\n      body: ${body}\n`,
    );

  it('declaring a redact or a merge', () => {
    expect(() => parseSinkMapping(withAction('redact', "{ id: '{key}' }"), 'probe.yaml')).toThrow(
      /must not declare `redact`/,
    );
    expect(() =>
      parseSinkMapping(
        withAction('merge', "{ id: '{key}', survivor: '{survivor}' }"),
        'probe.yaml',
      ),
    ).toThrow(/must not declare `merge`/);
  });

  it('naming a topic nothing publishes', () => {
    expect(() =>
      parseSinkMapping(base.replace('organisation.created', 'organisation.renamed'), 'probe.yaml'),
    ).toThrow(/not an organisation topic/);
  });

  it('naming a member field', () => {
    expect(() =>
      parseSinkMapping(`${base}  - from: /primary_email\n    to: email\n`, 'probe.yaml'),
    ).toThrow(/not something this graph holds about a organisation/);
  });

  it('subscribing to the dissolution with nothing to do about it', () => {
    expect(() =>
      parseSinkMapping(
        base.replace('    - organisation.created', '    - organisation.dissolved'),
        'probe.yaml',
      ),
    ).toThrow(/every dissolution would be a delivery with nothing to send/);
  });

  it('declaring a dissolve nothing would ever run', () => {
    expect(() => parseSinkMapping(withAction('dissolve', "{ id: '{key}' }"), 'probe.yaml')).toThrow(
      /does not subscribe to/,
    );
  });
});

describe('and what a member mapping is refused for, by the same rule', () => {
  it('declaring a dissolve', () => {
    const member = `
id: probe
version: 1
title: Probe
sink:
  piece: '@activepieces/piece-fixture'
  version: 1.0.0
  kind: crm
  key_property: ocmgr_member_id
  actions:
    upsert:
      action: custom_api_call
      path: /contacts
      body: { id: '{key}' }
    redact:
      action: custom_api_call
      path: /contacts
      body: { id: '{key}' }
    dissolve:
      action: custom_api_call
      path: /contacts
      body: { id: '{key}' }
samples:
  - name: one
    subject: { member_id: m1 }
    expect: { properties: { ocmgr_member_id: m1 } }
fields:
  - from: /member_id
    to: ocmgr_member_id
    when: always
`;
    // A person is merged away or erased. A derived organisation is what stops
    // being derived, so `member.dissolved` is an event that cannot arrive.
    expect(() => parseSinkMapping(member, 'probe.yaml')).toThrow(/must not declare `dissolve`/);
  });
});

it('maps an organisation custom field and clears a null value with always', () => {
  const mapping = parseSinkMapping(
    `${base}\n  - from: /custom.plan\n    to: plan\n    when: always\n`,
    'custom.yaml',
  );
  expect(
    applySinkFields(
      mapping,
      { organisation_id: 'o1', 'custom.plan': 'Enterprise' },
      { includePersonalData: false },
    ),
  ).toMatchObject({ plan: 'Enterprise' });
  expect(
    applySinkFields(
      mapping,
      { organisation_id: 'o1', 'custom.plan': null },
      { includePersonalData: false },
    ),
  ).toMatchObject({ plan: '' });
});
