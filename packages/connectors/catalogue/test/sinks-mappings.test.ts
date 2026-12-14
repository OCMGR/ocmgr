/**
 * The member sink mappings and the three things about them that
 * `sinks.test.ts` cannot check from the schema alone (ADR 0031).
 *
 * 1. **The pins are the reviewed ones.** A sink mapping names a package and a
 *    version, and what makes that version safe to run is a review somebody did
 *    once: the licences of everything the install puts on disk, and the
 *    integrity digest npm must match. `SinkHeader.integrity` is what the code
 *    checks and `docs/connectors.md` is where a person reads it, and this file is
 *    what stops the two drifting.
 * 2. **A warehouse keeps its keys on merge.** Erasure is owed downstream, but
 *    a warehouse row is not re-keyed. A sheet may blank the loser's row and
 *    point at the survivor while retaining the loser's key.
 * 3. **The vocabulary a mapping may name is the event catalogue's.** A key the
 *    events catalogue calls personal must not become a field a mapping can send
 *    without the gate, whichever file grew first.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  builtinSinkDir,
  loadCatalogue,
  loadSinkCatalogue,
  SINK_SUBJECT_FIELDS,
  type SinkMapping,
  sinkTransport,
} from '../src/index.js';

const sinks = loadSinkCatalogue(builtinSinkDir());
/*
 * The member mappings. The organisation ones are reviewed by
 * `sinks-organisations.test.ts`, and they carry no pin of their own on purpose:
 * one connection kind per package means one *pin* per package, and the member
 * mapping for each is where it lives.
 */
const mappings = [...sinks.byId.values()].filter((m) => m.subject === 'member' && !m.sink.adapter);
const byId = (id: string): SinkMapping => {
  const mapping = sinks.byId.get(id);
  if (mapping === undefined) throw new Error(`no sink mapping ${id}`);
  return mapping;
};

const repoFile = (path: string): string =>
  readFileSync(fileURLToPath(new URL(`../../../../${path}`, import.meta.url)), 'utf8');

const docs = repoFile('test/fixtures/site/sinks.md');
/** The pin table is the contributors' review record, not public documentation. */
const pins = repoFile('docs/connectors.md');

describe('the launch sinks', () => {
  it('limits Salesforce OAuth to REST access and unattended refresh with PKCE', () => {
    expect(byId('salesforce').sink.setup?.auth).toMatchObject({
      kind: 'oauth2',
      scopes: ['refresh_token', 'api'],
      pkce: 'S256',
      tokenAuth: 'body',
      refresh: 'standard',
    });
  });

  it('ships the member mappings', () => {
    expect(mappings.map((m) => m.id).sort()).toEqual([
      'google-sheets',
      'hubspot',
      'postgres',
      's3',
      'salesforce',
      'snowflake',
    ]);
  });

  it.each([
    ['salesforce', '@activepieces/piece-salesforce', '0.7.8'],
    ['snowflake', '@activepieces/piece-snowflake', '0.3.5'],
    ['postgres', '@activepieces/piece-postgres', '0.3.1'],
    ['s3', '@activepieces/piece-amazon-s3', '0.7.0'],
  ])('%s: pins the reviewed package and version', (id, piece, version) => {
    // Runtime dependencies are permitted (ADR 0028 amendment); the licence
    // gate walks the whole installed tree. Salesforce 0.8.0 is unreviewed,
    // so its pin stays on the reviewed release.
    expect(byId(id).sink.piece).toBe(piece);
    expect(byId(id).sink.version).toBe(version);
  });

  it('names every dependency licence the allow-list does not cover', () => {
    /*
     * A piece may bring runtime dependencies, so a mapping's licence review
     * covers the installed tree. `installPiece` refuses an installed package
     * whose own `license` is missing or outside the allow-list unless the
     * mapping names it; this is the review written down, on the one that needs
     * it. It is an exact list rather than a "has some entries" check, because
     * the failure being guarded against is somebody silencing a licence refusal
     * by adding a line, and an exact list makes that an edit a reviewer sees.
     */
    const named = Object.fromEntries(
      mappings.map((m) => [m.id, Object.keys(m.sink.licence_override?.dependencies ?? {})]),
    );
    expect(named).toEqual({
      'google-sheets': [],
      hubspot: [],
      salesforce: [],
      snowflake: [],
      postgres: [],
      s3: ['openpgp'],
    });
    expect(byId('s3').sink.licence_override?.dependencies?.openpgp?.licence).toBe(
      'LGPL-3.0-or-later',
    );
  });

  it('never pins the same package to two versions', () => {
    // `loadCatalogue` is the inbound catalogue: HubSpot is read *and* written,
    // by one installed copy of one piece, so the two files must agree about
    // which copy that is.
    const inbound = new Map(
      [...loadCatalogue(fileURLToPath(new URL('../pieces', import.meta.url))).byId.values()]
        .filter((m) => m.piece !== undefined)
        .map((m) => [m.piece?.name as string, m.piece?.version as string]),
    );
    for (const mapping of mappings) {
      const pinned = inbound.get(mapping.sink.piece);
      if (pinned !== undefined) expect(mapping.sink.version, mapping.id).toBe(pinned);
    }
  });

  it.each(mappings.map((m) => [m.id, m] as const))(
    '%s: erases, and re-points only a CRM',
    (id, m) => {
      expect(m.sink.actions.upsert, id).toBeDefined();
      // Erasure is owed downstream whatever the far side is (ADR 0016).
      expect(m.sink.actions.redact, `${id}: nothing here may be write-only`).toBeDefined();
      if (m.sink.kind === 'crm') {
        expect(m.sink.actions.merge, `${id}: a CRM sink must re-point a merge`).toBeDefined();
      } else {
        // A warehouse row is keyed by ocmgr's member id, so a merge is the
        // survivor's row being written and the loser's ceasing to be written to.
        // Rewriting the key in the one store whose value is that it does not get
        // rewritten would be the wrong trade.
        // One exception, and it still rewrites no key: a spreadsheet is read by
        // people, so the loser's row is blanked and points at the survivor —
        // the key column keeps the loser's id.
        if (sinkTransport(m.sink.actions.merge ?? m.sink.actions.upsert) === 'sheet')
          expect(JSON.stringify(m.sink.actions.merge?.body)).not.toMatch(
            /"key"\s*:\s*"\{survivor\}"/,
          );
        else expect(m.sink.actions.merge, `${id}: warehouses do not re-point`).toBeUndefined();
      }
    },
  );

  it.each(mappings.map((m) => [m.id, m] as const))('%s: proves the gate with a sample', (id, m) => {
    // The personal-data gate is the one behaviour a sample can prove and prose
    // cannot: one recorded subject, twice, with the flag either way.
    const shut = m.samples.filter((s) => !s.personal_data);
    expect(shut.length, `${id}: needs a personal-data-off sample`).toBeGreaterThan(0);
    const withheld = shut.flatMap((s) => s.expect.absent ?? []);
    expect(withheld.length, `${id}: its gate-off sample proves nothing`).toBeGreaterThan(0);
  });

  // Every action a mapping declares has a recorded subject beside it: "what does
  // an erasure actually send?" is a question somebody asks in a hurry, and a
  // sample answers it with no database and no credential.
  it.each(mappings.map((m) => [m.id, m] as const))('%s: has a sample for every action', (id, m) => {
    const actions = m.samples.map((s) => s.action);
    for (const which of Object.keys(m.sink.actions)) {
      expect(actions, `${id}: no ${which} sample`).toContain(which);
    }
  });

  it.each(mappings.map((m) => [m.id, m] as const))(
    '%s: keys on the graph, not on a person',
    (id, m) => {
      expect(m.sink.key_property, id).not.toMatch(/e-?mail/i);
      // The key travels as a field too, so a record somebody made by hand in the
      // CRM acquires one the first time we write to it.
      const key = m.fields.find((f) => f.from === '/member_id');
      expect(key, `${id}: nothing writes the member id`).toBeDefined();
      expect(key?.when, `${id}: the key must be sent on every write`).toBe('always');
    },
  );

  it.each(mappings.map((m) => [m.id, m] as const))('%s: sends nothing we do not hold', (id, m) => {
    for (const field of m.fields) {
      // ADR 0007. The loader refuses a `to` that is named for message text;
      // this is the other end — that no mapping found a synonym for it.
      expect(field.to, id).not.toMatch(/\b(body|text|content|message|transcript|excerpt)\b/i);
      expect(Object.keys(SINK_SUBJECT_FIELDS), id).toContain(field.from.replace(/^\//, ''));
      // Only `/email_verified` may say an address was proved, and none of the
      // launch mappings sends even that: a CRM told "verified" about an address
      // a forum user typed is a CRM that will mail on our word.
      expect(field.from, id).not.toBe('/email_verified');
    }
  });
});

describe('test/fixtures/site/sinks.md', () => {
  /** `| `x` | … |` → the first cell of every row of the table under a heading. */
  function tableKeys(heading: string): string[] {
    const start = docs.indexOf(heading);
    expect(start, `test/fixtures/site/sinks.md has no "${heading}"`).toBeGreaterThan(-1);
    const rest = docs.slice(start + heading.length);
    const end = rest.search(/\n#{2,3} /);
    const section = end === -1 ? rest : rest.slice(0, end);
    return [...section.matchAll(/^\| *`([^`]+)` *\|/gm)].map((m) => m[1] as string);
  }

  it('documents every field a mapping may name, and no field it may not', () => {
    // The vocabulary is generated in the sense that matters: it is one list, in
    // `sinks.ts`, and the table is checked against it rather than maintained
    // beside it.
    expect(tableKeys('### The field vocabulary').sort()).toEqual(
      Object.keys(SINK_SUBJECT_FIELDS).sort(),
    );
  });

  it('marks as personal exactly what the event catalogue withholds', () => {
    const section = docs.slice(docs.indexOf('### The field vocabulary'));
    for (const [name, spec] of Object.entries(SINK_SUBJECT_FIELDS)) {
      const row = new RegExp(`^\\| \`${name}\` \\|([^\n]*)$`, 'm').exec(section);
      expect(row, `test/fixtures/site/sinks.md has no row for ${name}`).not.toBeNull();
      expect(/\bpersonal\b/.test(row?.[1] ?? ''), `${name}'s row`).toBe(spec.personal);
    }
  });

  it('agrees with the digest in the header, where the header carries one', () => {
    /*
     * `SinkHeader.integrity` is the pin the code checks; the table is what a
     * person reads. Two places, one value, and this is the test that stops them
     * drifting. A write-only package needs a mapping with `integrity`;
     * `sinkPieceMapping` refuses to install it without a pin.
     */
    for (const mapping of mappings) {
      if (mapping.sink.integrity === undefined) continue;
      const row = new RegExp(
        `^\\| \`${mapping.id}\` \\|[^\n]*\`${mapping.sink.integrity.replace(/[+/=]/g, '\\$&')}\``,
        'm',
      );
      expect(
        row.test(pins),
        `docs/connectors.md: ${mapping.id}'s digest is not the header's`,
      ).toBe(true);
    }
  });

  it('pins every write-only piece, because an unpinned one cannot be installed', () => {
    /*
     * Each write-only piece carries a digest. Without one, `sinkPieceMapping`
     * refuses installation, so a missing digest is a sink nobody can create.
     *
     * HubSpot is the exception and must stay one: it is read *and* written, the
     * ingest mapping's `pieces/hubspot.yaml` carries the pin, and a second digest
     * beside it is how two pins for one package come apart.
     */
    for (const mapping of mappings) {
      if (mapping.id === 'hubspot') {
        expect(mapping.sink.integrity, 'hubspot is pinned by its ingest mapping').toBeUndefined();
        continue;
      }
      expect(mapping.sink.integrity, `${mapping.id} is unpinned`).toBeDefined();
    }
  });

  it('keeps the pin table honest', () => {
    for (const mapping of mappings) {
      const row = new RegExp(
        `^\\| \`${mapping.id}\` \\| \`${mapping.sink.piece.replace(/[/@-]/g, '\\$&')}\` \\| \`${mapping.sink.version.replace(/\./g, '\\.')}\` \\| \`sha512-[^\`]+\` \\| MIT \\|`,
        'm',
      );
      expect(row.test(pins), `docs/connectors.md: no pin row for ${mapping.id}`).toBe(true);
    }
  });
});

describe('the vocabulary and the event catalogue', () => {
  const events = repoFile('packages/events/src/catalogue.ts');
  const keyList = (name: string): string[] => {
    const match = new RegExp(`${name}[^=]*= \\[([^\\]]*)\\]`).exec(events);
    if (match === null) throw new Error(`${name} is not in the event catalogue`);
    return [...(match[1] as string).matchAll(/'([a-z_]+)'/g)].map((m) => m[1] as string);
  };

  it('withholds everything the event payloads withhold', () => {
    // The leak direction: a key `eventProfile` only releases with the workspace
    // flag on must never be a sink field that travels without it. Renamed on
    // the way through — `email` is rendered as `primary_email` — so the check is
    // on the rendered name where the renderer gives one.
    const renamed: Record<string, string> = { email: 'primary_email' };
    for (const key of keyList('PERSONAL_PROFILE_KEYS')) {
      const field = SINK_SUBJECT_FIELDS[renamed[key] ?? key];
      if (field === undefined) continue; // Not offered to sinks at all, which is stricter still.
      expect(field.personal, `${key} travels without the gate`).toBe(true);
    }
  });

  it('offers every public event attribute without the gate', () => {
    // The other direction: the public keys are what makes a far-side record
    // readable by a human, and a sink that could not send them would be a sink
    // nobody turns on. Location is personal on both sides.
    for (const key of keyList('PUBLIC_PROFILE_KEYS')) {
      expect(Object.keys(SINK_SUBJECT_FIELDS), `${key} is not offered to a sink`).toContain(key);
      expect(SINK_SUBJECT_FIELDS[key]?.personal, key).toBe(false);
    }
    expect(keyList('PERSONAL_PROFILE_KEYS')).toEqual(
      expect.arrayContaining(['location_city', 'location_country']),
    );
  });
});

it('keeps the Snowflake setup SQL complete and nullable for both sink mappings', () => {
  for (const [id, table, stamp] of [
    ['snowflake', 'OCMGR_MEMBERS', 'REDACTED'],
    ['snowflake-organisations', 'OCMGR_ORGANISATIONS', 'DISSOLVED'],
  ] as const) {
    const mapping = byId(id);
    const ddl = docs.match(
      new RegExp(
        `CREATE TABLE IF NOT EXISTS OCMGR_TEST\\.PUBLIC\\.${table} \\(([\\s\\S]*?)\\n\\);`,
      ),
    )?.[1];
    expect(ddl, `${id} setup table`).toBeDefined();
    const columns = new Map(
      (ddl ?? '')
        .trim()
        .split('\n')
        .map((line) => {
          const [name, ...type] = line.trim().replace(/,$/, '').split(/\s+/);
          return [name, type.join(' ')];
        }),
    );
    expect([...columns.keys()].sort()).toEqual(
      [...mapping.fields.map((field) => field.to.toUpperCase()), 'VERSION', stamp].sort(),
    );
    expect(columns.get(mapping.sink.key_property.toUpperCase())).toBe('VARCHAR NOT NULL');
    for (const [name, type] of columns)
      if (name !== mapping.sink.key_property.toUpperCase()) expect(type).not.toContain('NOT NULL');
    expect(columns.get(stamp)).toBe('BOOLEAN');
    expect(columns.get('VERSION')).toBe('VARCHAR');
    expect(docs).toContain(
      `GRANT SELECT, INSERT, UPDATE ON TABLE OCMGR_TEST.PUBLIC.${table} TO ROLE OCMGR_WRITER;`,
    );
  }
});
