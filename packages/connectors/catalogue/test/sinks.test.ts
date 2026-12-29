/**
 * What every shipped sink mapping has to be true of, and the refusals that stop
 * a mapping from being merely wrong (ADR 0031).
 *
 * The samples are the load-bearing half: a mapping's recorded subject goes
 * through the action's field renderer, so "what does this send to a
 * customer's CRM?" is answerable in this file, with no database, no credential
 * and no network.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  applySinkFields,
  builtinSinkDir,
  fillSinkTokens,
  isSqlWarehouse,
  loadSinkCatalogue,
  parseSinkMapping,
  redactSinkFields,
  SINK_SUBJECT_FIELDS,
  sampleProperties,
  sinkMappingById,
  sinkWrittenProperties,
} from '../src/sinks.js';

const catalogue = loadSinkCatalogue(builtinSinkDir());
/*
 * The member half of the catalogue, which is what this file is about.
 *
 * The organisation mappings share the parser, the sample evaluator and
 * every refusal below, and they share none of the *member* facts the blocks
 * that follow assert — `/member_id` as the key, a `redact` action, the member
 * field vocabulary. `sinks-organisations.test.ts` is their half, through the
 * same functions.
 */
const mappings = [...catalogue.byId.values()].filter((m) => m.subject === 'member');

const base = `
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
samples:
  - name: one
    subject: { member_id: m1 }
    expect: { properties: { ocmgr_member_id: m1 } }
fields:
  - from: /member_id
    to: ocmgr_member_id
`;

const withYaml = (extra: string) => parseSinkMapping(`${base}${extra}`, 'probe.yaml');

describe('the shipped sink mappings', () => {
  it('loads at least the launch CRM', () => {
    expect(catalogue.byId.has('hubspot')).toBe(true);
  });

  it.each(mappings.map((m) => [m.id, m] as const))(
    '%s: every sample round-trips',
    (_id, mapping) => {
      for (const sample of mapping.samples) {
        /*
         * By the action it names, not by `applySinkFields` in every case: a
         * `redact` sample evaluated as an upsert of an empty subject says every
         * `present` field is *absent*, where an erasure in fact sends each of
         * them as `''`. That is the whole difference between "we have nothing to
         * say" and "clear what we said", and a sample that gets it backwards
         * documents the opposite of what the engine does.
         */
        const properties = sampleProperties(mapping, sample);
        if (sample.expect.properties !== undefined) {
          expect(properties, `${mapping.id}: sample "${sample.name}"`).toEqual(
            sample.expect.properties,
          );
        }
        for (const absent of sample.expect.absent ?? []) {
          expect(
            Object.keys(properties),
            `${mapping.id}: "${sample.name}" leaked ${absent}`,
          ).not.toContain(absent);
        }
      }
    },
  );

  it.each(mappings.map((m) => [m.id, m] as const))(
    '%s: has samples and a redact',
    (_id, mapping) => {
      expect(mapping.samples.length).toBeGreaterThan(0);
      if (mapping.sink.kind === 'crm') expect(mapping.sink.actions.redact).toBeDefined();
    },
  );

  it.each(mappings.map((m) => [m.id, m] as const))(
    '%s: names no field we do not hold',
    (_id, m) => {
      for (const field of m.fields) {
        expect(Object.keys(SINK_SUBJECT_FIELDS)).toContain(field.from.replace(/^\//, ''));
      }
    },
  );

  it('keys on the member id and never on an address', () => {
    for (const mapping of mappings) {
      expect(mapping.sink.key_property).not.toMatch(/email/i);
      expect(JSON.stringify(mapping.sink.actions.upsert.body)).not.toMatch(
        /idProperty["':\s]+email/i,
      );
    }
  });
});

/*
 * A mapping that checks every property it writes must tell a person, in its
 * hint, every property to create. Naming only the key would leave every upsert
 * failing on the rest.
 */
describe('a mapping that checks every property it writes', () => {
  const hubspot = readFileSync(join(builtinSinkDir(), 'hubspot.yaml'), 'utf8');
  it('ships hints that name every written property', () => {
    for (const id of ['hubspot', 'hubspot-companies']) {
      const mapping = catalogue.byId.get(id);
      expect(mapping?.sink.properties_check, id).toBeDefined();
      for (const name of sinkWrittenProperties(mapping as never))
        expect(mapping?.sink.key_property_hint, `${id}: ${name}`).toContain(name);
    }
  });
  it('is refused when the hint leaves one out', () => {
    expect(() => parseSinkMapping(hubspot.replace('ocmgr_sources,', ''), 'hubspot.yaml')).toThrow(
      /key_property_hint must name every property.*ocmgr_sources/,
    );
  });
});

describe('what a sink mapping is refused for', () => {
  it('a crm mapping with no redact action', () => {
    expect(() =>
      parseSinkMapping(base.replace(/ {4}redact:\n(?: {6}.*\n)+/, ''), 'probe.yaml'),
    ).toThrow(/redact/);
  });

  it.each(['my-col', 'my.col'])('refuses warehouse column %s at load', (name) => {
    expect(() =>
      parseSinkMapping(
        `${base.replace('kind: crm', 'kind: warehouse')}  - from: /name\n    to: ${name}\n`,
        'probe.yaml',
      ),
    ).toThrow(/SQL identifier/);
  });

  it('refuses a merge marker that overwrites a field or is missing from property creation', () => {
    const marker = (name: string) =>
      base.replace('  actions:', `  merge_property: ${name}\n  actions:`);
    for (const name of ['ocmgr_member_id', 'OCMGR_MEMBER_ID']) {
      expect(() => parseSinkMapping(marker(name), 'probe.yaml')).toThrow(/overwrite/);
    }
    expect(() =>
      parseSinkMapping(`${marker('Email')}  - from: /primary_email\n    to: email\n`, 'probe.yaml'),
    ).toThrow(/overwrite/);
    const missing = marker('merged_into').replace(
      '  actions:',
      '  key_property_create:\n    action: custom_api_call\n    path: /properties\n    body: { name: ocmgr_member_id }\n  actions:',
    );
    expect(() => parseSinkMapping(missing, 'probe.yaml')).toThrow(/must declare/);
    expect(() =>
      parseSinkMapping(missing.replace('name: ocmgr_member_id', 'name: merged_into'), 'probe.yaml'),
    ).not.toThrow();
  });

  it('a field naming something the graph does not hold', () => {
    expect(() => withYaml('  - from: /lead_score\n    to: score\n')).toThrow(/vocabulary/);
  });

  it('a field that is message text', () => {
    expect(() => withYaml('  - from: /name\n    to: message_text\n')).toThrow(/ADR 0007/);
  });

  it('a field claiming verification from something that is not `email_verified`', () => {
    expect(() => withYaml('  - from: /primary_email\n    to: email_verified_flag\n')).toThrow(
      /verified/,
    );
  });

  it('but allows the one field that really does say so', () => {
    const mapping = withYaml('  - from: /email_verified\n    to: hs_email_verified\n');
    expect(mapping.fields.at(-1)?.to).toBe('hs_email_verified');
  });

  it('two fields writing the same property', () => {
    expect(() => withYaml('  - from: /name\n    to: ocmgr_member_id\n')).toThrow(/both write/);
  });

  /*
   * The key is `/member_id` and nothing else (ADR 0031).
   *
   * `{fields}` and `{key}` land in one property object over there, so a field
   * whose `to` is the key property *is* the key. A mapping with
   * `from: /primary_email, to: ocmgr_member_id` would key somebody else's CRM on
   * an address — matching two of their records on our evidence, on a value that
   * moves the moment a better observation arrives. Refused where it is written
   * rather than discovered in a CRM.
   */
  it('a field writing the key property from anything but the member id', () => {
    const probe = base.replace(
      '  - from: /member_id\n    to: ocmgr_member_id\n',
      '  - from: /primary_email\n    to: ocmgr_member_id\n',
    );
    expect(() => parseSinkMapping(probe, 'probe.yaml')).toThrow(/key property/);
  });

  it('and case-insensitively, because Salesforce field names are', () => {
    const probe = base.replace(
      '  - from: /member_id\n    to: ocmgr_member_id\n',
      '  - from: /member_id\n    to: ocmgr_member_id\n  - from: /primary_email\n    to: OCMGR_Member_ID\n',
    );
    expect(() => parseSinkMapping(probe, 'probe.yaml')).toThrow(/key property/);
  });

  it('an action using a token nothing supplies', () => {
    expect(() =>
      parseSinkMapping(base.replace("{ id: '{key}' }", "{ id: '{secret}' }"), 'probe.yaml'),
    ).toThrow(/\{secret\}/);
  });

  it('a sample naming an action the mapping lacks', () => {
    expect(() =>
      parseSinkMapping(
        base.replace('  - name: one\n', '  - name: one\n    action: merge\n'),
        'probe.yaml',
      ),
    ).toThrow(/merge/);
  });
});

describe('what an erasure sends', () => {
  const mapping = withYaml('  - from: /primary_email\n    to: email\n');

  /*
   * The one thing a redaction is for, and the one thing an upsert of an empty
   * subject does not do. `present` is the default, so an upsert of somebody with
   * no address simply omits `email` — which leaves last month's address sitting
   * in the CRM. An erasure has to say `''`.
   */
  it('blanks every property the mapping writes, not just the ones it has values for', () => {
    expect(redactSinkFields(mapping, 'm1')).toEqual({ ocmgr_member_id: 'm1', email: '' });
  });

  it('never blanks the key, however the mapping spells it', () => {
    const cased = parseSinkMapping(
      base
        .replace('key_property: ocmgr_member_id', 'key_property: ocmgr_member_id__c')
        .replace(
          '  - from: /member_id\n    to: ocmgr_member_id\n',
          '  - from: /member_id\n    to: OCMGR_Member_Id__c\n',
        ),
      'probe.yaml',
    );
    // One key, spelt once: `OCMGR_Member_Id__c` and `ocmgr_member_id__c` are the
    // same Salesforce field; sending both would send the blank as well as the id.
    expect(redactSinkFields(cased, 'm1')).toEqual({ OCMGR_Member_Id__c: 'm1' });
  });

  it('is what a `redact` sample is evaluated with', () => {
    const properties = sampleProperties(mapping, {
      name: 'an erasure',
      action: 'redact',
      subject: { member_id: 'm1', primary_email: 'ada@acme.io' },
      personal_data: true,
      expect: {},
    });
    expect(properties.email, 'cleared, not omitted, and not resent').toBe('');
  });
});

describe('the personal-data gate', () => {
  const mapping = withYaml('  - from: /primary_email\n    to: email\n');
  const subject = { member_id: 'm1', primary_email: 'ada@acme.io' };

  it('withholds a personal field when the workspace has not turned it on', () => {
    expect(applySinkFields(mapping, subject, { includePersonalData: false })).toEqual({
      ocmgr_member_id: 'm1',
    });
  });

  it('sends it when the workspace has', () => {
    expect(applySinkFields(mapping, subject, { includePersonalData: true })).toEqual({
      ocmgr_member_id: 'm1',
      email: 'ada@acme.io',
    });
  });

  it('keeps the external key even when the field allow-list names only data', () => {
    expect(
      applySinkFields(mapping, subject, { includePersonalData: true, allow: ['email'] }),
    ).toEqual({ ocmgr_member_id: 'm1', email: 'ada@acme.io' });
  });

  it('withholds a field the workspace has narrowed away', () => {
    expect(
      applySinkFields(mapping, subject, { includePersonalData: true, allow: ['ocmgr_member_id'] }),
    ).toEqual({ ocmgr_member_id: 'm1' });
  });
});

describe('`when`', () => {
  it('empties a warehouse column whose value has gone, and leaves a CRM property alone', () => {
    const cleared = (id: string) => {
      const mapping = sinkMappingById(id, catalogue);
      return applySinkFields(
        mapping,
        { member_id: 'm1', name: 'Ada' },
        { includePersonalData: false, clearEmpty: isSqlWarehouse(mapping) },
      );
    };
    for (const id of ['postgres', 'snowflake', 'bigquery']) {
      const row = cleared(id);
      expect(row, id).toMatchObject({ name: 'Ada', title: null, company: null });
      // Withheld by the personal-data setting, which is not the same as gone.
      expect(row, id).not.toHaveProperty('email');
    }
    expect(cleared('hubspot')).not.toHaveProperty('jobtitle');
    expect(cleared('salesforce')).not.toHaveProperty('Title');
    expect(cleared('google-sheets')).not.toHaveProperty('title');
  });

  it('`changed` omits a value the far side already has', () => {
    const mapping = withYaml('  - from: /name\n    to: ocmgr_name\n    when: changed\n');
    const subject = { member_id: 'm1', name: 'Ada' };
    expect(
      applySinkFields(mapping, subject, {
        includePersonalData: true,
        previous: { ocmgr_name: 'Ada' },
      }),
    ).toEqual({ ocmgr_member_id: 'm1' });
    expect(
      applySinkFields(mapping, subject, {
        includePersonalData: true,
        previous: { ocmgr_name: 'Ada L' },
      }),
    ).toEqual({ ocmgr_member_id: 'm1', ocmgr_name: 'Ada' });
    // In a warehouse an empty value is a change too, once.
    for (const [previous, sent] of [
      ['Ada', { ocmgr_name: null }],
      [null, {}],
    ] as const)
      expect(
        applySinkFields(
          mapping,
          { member_id: 'm1' },
          { includePersonalData: true, clearEmpty: true, previous: { ocmgr_name: previous } },
        ),
      ).toEqual({ ocmgr_member_id: 'm1', ...sent });
  });

  it('`always` clears a joined list that has gone empty', () => {
    const mapping = withYaml(
      "  - from: /tags\n    to: ocmgr_tags\n    join: ';'\n    when: always\n",
    );
    expect(
      applySinkFields(mapping, { member_id: 'm1', tags: [] }, { includePersonalData: true }),
    ).toEqual({ ocmgr_member_id: 'm1', ocmgr_tags: '' });
  });

  it('`present` leaves a property alone rather than blanking it', () => {
    const mapping = withYaml('  - from: /company\n    to: company\n');
    expect(applySinkFields(mapping, { member_id: 'm1' }, { includePersonalData: true })).toEqual({
      ocmgr_member_id: 'm1',
    });
  });
});

describe('token substitution', () => {
  it('replaces a whole-string token with the value, not its text', () => {
    expect(fillSinkTokens({ properties: '{fields}' }, { fields: { a: 1 } })).toEqual({
      properties: { a: 1 },
    });
  });

  it('cannot be made to change a request’s shape from a member’s own data', () => {
    const filled = fillSinkTokens({ id: '{key}' }, { key: '{"a":1}' });
    expect(filled).toEqual({ id: '{"a":1}' });
  });

  it('encodes a token interpolated into a path', () => {
    expect(fillSinkTokens('/contacts/{key}/x', { key: 'a b/c' }, true)).toBe(
      '/contacts/a%20b%2Fc/x',
    );
  });

  it('refuses a token nothing supplies', () => {
    expect(() => fillSinkTokens('{survivor}', {})).toThrow(/survivor/);
  });
});
