/**
 * The Google Sheets sink: verify on an empty, a matching and a
 * mismatching tab; upsert by our id; redact; merge; dissolve; pacing under the
 * write quota; nothing ever keyed on an email.
 *
 * The fake is a spreadsheet: a grid per tab, answering the Sheets v4 values
 * requests the host composes through the piece's `custom_api_call`.
 */
import { loadSinkCatalogue, sinkMappingById } from '@ocmgr/connector-catalogue';
import { describe, expect, it } from 'vitest';
import { pieceMapping } from '../src/catalogue.js';
import {
  columnLetter,
  invokeSheetAction,
  SHEETS_MAX_ROWS,
  SHEETS_READ_ROWS,
  SheetsPacer,
  sheetHeader,
} from '../src/sheets.js';
import { invokeSinkAction } from '../src/sinks.js';
import { context } from './breadth-fakes.js';
import { fakeSheets, SPREADSHEET } from './sheets-fake.js';

const members = sinkMappingById('google-sheets', loadSinkCatalogue());
const organisations = sinkMappingById('google-sheets-organisations', loadSinkCatalogue());
const piece = pieceMapping('piece:google-sheets');

let connection = 0;
const ctx = () => ({
  ...context({ enabled: true, spreadsheet_id: SPREADSHEET, sheet: 'ocmgr_members' }),
  connectionId: `sheet-test-${++connection}`,
});
const action = (mapping = members, name: 'upsert' | 'redact' | 'merge' | 'dissolve') => {
  const a = mapping.sink.actions[name];
  if (!a) throw new Error(`no ${name}`);
  return a;
};
const run = (
  sheet: ReturnType<typeof fakeSheets>,
  name: 'upsert' | 'redact' | 'merge' | 'dissolve',
  tokens: Record<string, unknown>,
  mapping = members,
) =>
  invokeSinkAction(ctx(), {
    sink: mapping,
    piece,
    action: action(mapping, name),
    tokens,
    runtime: sheet.runtime,
  });
const check = (
  sheet: ReturnType<typeof fakeSheets>,
  which: 'key_property_check' | 'key_property_create',
  mapping = members,
) => {
  const a = mapping.sink[which];
  if (!a) throw new Error('no check');
  return invokeSinkAction(ctx(), {
    sink: mapping,
    piece,
    action: a,
    tokens: {},
    runtime: sheet.runtime,
  });
};
const HEADER = sheetHeader(members);

describe('google-sheets sink', () => {
  it('verify: writes the header on an empty tab, accepts a matching one, refuses another', async () => {
    const empty = fakeSheets();
    expect(await check(empty, 'key_property_check')).toMatchObject({
      status: 'skipped',
      code: 404,
    });
    expect(await check(empty, 'key_property_create')).toMatchObject({ status: 'ok' });
    expect(empty.tabs.ocmgr_members?.[0]).toEqual(HEADER);
    expect(await check(empty, 'key_property_check')).toMatchObject({
      status: 'ok',
      response: { body: { header: 'matches' } },
    });
    const theirs = fakeSheets({ ocmgr_members: [['Name', 'Email', 'Notes']] });
    expect(await check(theirs, 'key_property_check')).toMatchObject({
      status: 'skipped',
      code: 409,
    });
    expect(await check(theirs, 'key_property_create')).toMatchObject({
      status: 'skipped',
      code: 409,
    });
    expect(theirs.tabs.ocmgr_members).toEqual([['Name', 'Email', 'Notes']]);
    expect(theirs.asked.some((a) => a.method !== 'GET')).toBe(false);
    // A missing tab is the vendor's 400, said as a skip.
    expect(await check(fakeSheets({}), 'key_property_check')).toMatchObject({
      status: 'skipped',
      code: 400,
    });
  });

  describe.each([
    { mapping: members, tab: 'ocmgr_members' },
    { mapping: organisations, tab: 'ocmgr_organisations' },
  ])('$tab', ({ mapping, tab }) => {
    const header = sheetHeader(mapping);
    it('requires an empty tab before initializing', async () => {
      for (const rows of [
        [[], ['existing']],
        [[], ['', '', 0]],
        [Array(header.length).fill('').concat('Notes')],
      ]) {
        const sheet = fakeSheets({ [tab]: rows });
        for (const op of ['key_property_check', 'key_property_create'] as const)
          expect(await check(sheet, op, mapping)).toMatchObject({ status: 'skipped', code: 409 });
        expect(sheet.tabs[tab]).toEqual(rows);
        expect(sheet.asked.some((r) => r.method === 'PUT')).toBe(false);
      }
    });

    it('keeps existing keys writable at the row limit and refuses another append', async () => {
      const sheet = fakeSheets({
        [tab]: [header, ...Array.from({ length: SHEETS_MAX_ROWS - 2 }, (_, i) => [String(i)])],
      });
      const write = (key: string, name: string) =>
        run(sheet, 'upsert', { key, fields: { name } }, mapping);
      expect(await write('last', 'Last')).toMatchObject({ status: 'ok' });
      expect(await write('extra', 'Extra')).toMatchObject({
        status: 'skipped',
        code: 413,
        issue: 'sheet_limit',
      });
      expect(sheet.tabs[tab]).toHaveLength(SHEETS_MAX_ROWS);
      expect(await write('last', 'Updated')).toMatchObject({ status: 'ok' });
      expect(sheet.tabs[tab]?.at(-1)?.[header.indexOf('name')]).toBe('Updated');
      expect(sheet.asked.filter((r) => r.url.endsWith(':append'))).toHaveLength(1);
    });
  });

  it('keeps erasure working when several new members reach the row limit together', async () => {
    const sheet = fakeSheets({
      ocmgr_members: [
        HEADER,
        ...Array.from({ length: SHEETS_MAX_ROWS - 2 }, (_, i) => [String(i), `Name ${i}`]),
      ],
    });
    const added = await Promise.all(
      ['a', 'b', 'c', 'd'].map((key) => run(sheet, 'upsert', { key, fields: { name: key } })),
    );
    expect(added.every((outcome) => outcome.status === 'ok')).toBe(true);
    expect(sheet.tabs.ocmgr_members?.length).toBeGreaterThan(SHEETS_MAX_ROWS);
    expect(
      await run(sheet, 'redact', { key: '7', fields: { name: '', redacted: true } }),
    ).toMatchObject({ status: 'ok', farId: '9' });
    expect(sheet.tabs.ocmgr_members?.[8]?.[HEADER.indexOf('name')]).toBe('');
    expect(await check(sheet, 'key_property_check')).toMatchObject({ status: 'ok' });
    expect(await run(sheet, 'upsert', { key: 'e', fields: { name: 'e' } })).toMatchObject({
      status: 'skipped',
      issue: 'sheet_limit',
    });
  });

  it('upserts by our id: appends a new member, updates only the cells a delivery carries', async () => {
    const sheet = fakeSheets({ ocmgr_members: [HEADER] });
    const ada = '018f0000-0000-7000-8000-000000000010';
    expect(
      await run(sheet, 'upsert', {
        key: ada,
        fields: {
          member_id: ada,
          name: 'Ada Lovelace',
          email: 'ada@acme.io',
          version: 'e1',
          redacted: false,
        },
      }),
    ).toMatchObject({ status: 'ok', providerReceipt: 'google-sheets' });
    const col = (name: string) => HEADER.indexOf(name);
    expect(sheet.tabs.ocmgr_members?.[1]?.[0]).toBe(ada);
    expect(sheet.tabs.ocmgr_members?.[1]?.[col('name')]).toBe('Ada Lovelace');
    // Somebody typed a title into the sheet; a delivery without one leaves it.
    (sheet.tabs.ocmgr_members?.[1] as unknown[])[col('title')] = 'typed by a human';
    expect(
      await run(sheet, 'upsert', {
        key: ada,
        fields: {
          member_id: ada,
          name: 'Ada King',
          email: 'ada@new.example',
          version: 'e2',
          redacted: false,
        },
      }),
    ).toMatchObject({ status: 'ok', farId: '2', providerReceipt: 'google-sheets' });
    expect(sheet.tabs.ocmgr_members).toHaveLength(2);
    expect(sheet.tabs.ocmgr_members?.[1]?.[col('name')]).toBe('Ada King');
    expect(sheet.tabs.ocmgr_members?.[1]?.[col('title')]).toBe('typed by a human');
    // A value that looks like a formula is a string: every write is RAW (asserted by the fake).
    // It is quoted, so a CSV downloaded from the tab and opened
    // in Excel reads it as text too — the rule `ocmgr export` applies.
    await run(sheet, 'upsert', {
      key: ada,
      fields: { member_id: ada, name: '=IMPORTXML("https://evil")', title: '@SUM(A1)' },
    });
    expect(sheet.tabs.ocmgr_members?.[1]?.[col('name')]).toBe(`'=IMPORTXML("https://evil")`);
    expect(sheet.tabs.ocmgr_members?.[1]?.[col('title')]).toBe(`'@SUM(A1)`);
    for (const lead of ['+', '-', '\t', '\r']) {
      await run(sheet, 'upsert', { key: ada, fields: { member_id: ada, name: `${lead}1+1` } });
      expect(sheet.tabs.ocmgr_members?.[1]?.[col('name')]).toBe(`'${lead}1+1`);
    }
    // A number keeps its sign and its type; an ordinary string is untouched.
    await run(sheet, 'upsert', {
      key: ada,
      fields: { member_id: ada, name: 'Ada King', activity_90d: -3 },
    });
    expect(sheet.tabs.ocmgr_members?.[1]?.[col('name')]).toBe('Ada King');
    expect(sheet.tabs.ocmgr_members?.[1]?.[col('activity_90d')]).toBe(-3);
  });

  it('never keys on an email: a row with the same address is somebody else', async () => {
    const other = '018f0000-0000-7000-8000-0000000000ff';
    const row = HEADER.map((h) => (h === 'member_id' ? other : h === 'email' ? 'ada@acme.io' : ''));
    const sheet = fakeSheets({ ocmgr_members: [HEADER, row] });
    await run(sheet, 'upsert', {
      key: '018f0000-0000-7000-8000-000000000010',
      fields: { member_id: '018f0000-0000-7000-8000-000000000010', email: 'ada@acme.io' },
    });
    expect(sheet.tabs.ocmgr_members).toHaveLength(3);
    expect(sheet.tabs.ocmgr_members?.[1]?.[0]).toBe(other);
    // The only read that finds a row is column A, in the pre-write snapshot.
    const finds = sheet.asked.filter((a) => a.url.endsWith(':getByDataFilter'));
    expect(finds).toHaveLength(1);
    const body = finds[0]?.body as { dataFilters?: { gridRange: unknown }[] } | undefined;
    expect(body?.dataFilters?.[0]?.gridRange).toMatchObject({
      startColumnIndex: 0,
      endColumnIndex: 1,
    });
    expect(sheet.asked.some((a) => a.query.majorDimension === 'COLUMNS')).toBe(false);
    for (const mapping of [members, organisations]) {
      expect(mapping.sink.key_property).toMatch(/^(member|organisation)_id$/);
      expect(sheetHeader(mapping)[0]).toBe(mapping.sink.key_property);
    }
  });

  it('redact blanks every mapped column, keeps the id and says redacted', async () => {
    const ada = '018f0000-0000-7000-8000-000000000010';
    const full = HEADER.map((h) => (h === 'member_id' ? ada : `old ${h}`));
    const sheet = fakeSheets({ ocmgr_members: [HEADER, full] });
    const fields = Object.fromEntries([
      ...members.fields.map((f) => [f.to, f.to === 'member_id' ? ada : null]),
      ['version', 'e9'],
      ['redacted', true],
    ]);
    expect(await run(sheet, 'redact', { key: ada, fields })).toMatchObject({ status: 'ok' });
    const after = sheet.tabs.ocmgr_members?.[1] as unknown[];
    expect(after[0]).toBe(ada);
    for (const f of members.fields.filter((f) => f.to !== 'member_id'))
      expect(after[HEADER.indexOf(f.to)], f.to).toBe('');
    expect(after[HEADER.indexOf('redacted')]).toBe(true);
    // Erasing somebody we never wrote is nothing to do, and writes nothing.
    const none = fakeSheets({ ocmgr_members: [HEADER] });
    expect(await run(none, 'redact', { key: 'never-written', fields })).toMatchObject({
      status: 'ok',
    });
    expect(none.tabs.ocmgr_members).toHaveLength(1);
  });

  it('erases every row holding the id, not only the first', async () => {
    const ada = '018f0000-0000-7000-8000-000000000012';
    const full = HEADER.map((h) => (h === 'member_id' ? ada : `old ${h}`));
    const other = HEADER.map((h) => (h === 'member_id' ? 'someone-else' : `keep ${h}`));
    // Two sinks on one tab, or a copied row: the same id twice.
    const sheet = fakeSheets({ ocmgr_members: [HEADER, full, other, [...full]] });
    const fields = Object.fromEntries([
      ...members.fields.map((f) => [f.to, f.to === 'member_id' ? ada : null]),
      ['version', 'e9'],
      ['redacted', true],
    ]);
    expect(await run(sheet, 'redact', { key: ada, fields })).toMatchObject({ status: 'ok' });
    for (const at of [1, 3]) {
      const after = sheet.tabs.ocmgr_members?.[at] as unknown[];
      expect(after[0]).toBe(ada);
      expect(after[HEADER.indexOf('email')], `row ${at}`).toBe('');
      expect(after[HEADER.indexOf('name')], `row ${at}`).toBe('');
      expect(after[HEADER.indexOf('redacted')], `row ${at}`).toBe(true);
    }
    const untouched = sheet.tabs.ocmgr_members?.[2] as unknown[];
    expect(untouched[HEADER.indexOf('name')]).toBe('keep name');
  });

  it('merge blanks the losing row and points it at the survivor', async () => {
    const loser = '018f0000-0000-7000-8000-000000000011';
    const survivor = '018f0000-0000-7000-8000-000000000010';
    const row = HEADER.map((h) => (h === 'member_id' ? loser : `old ${h}`));
    const sheet = fakeSheets({ ocmgr_members: [HEADER, row] });
    expect(await run(sheet, 'merge', { key: loser, survivor, fields: {} })).toMatchObject({
      status: 'ok',
    });
    const after = sheet.tabs.ocmgr_members?.[1] as unknown[];
    expect(after[0]).toBe(loser);
    expect(after[HEADER.indexOf('merged_into')]).toBe(survivor);
    expect(after[HEADER.indexOf('name')]).toBe('');
    expect(after[HEADER.indexOf('email')]).toBe('');
  });

  it('dissolve keeps an organisation row and its id, zeroes the headcount', async () => {
    const header = sheetHeader(organisations);
    const org = '018f0000-0000-7000-8000-0000000000a1';
    const row = header.map((h) =>
      h === 'organisation_id' ? org : h === 'members' ? 14 : `old ${h}`,
    );
    const sheet = fakeSheets({ ocmgr_organisations: [header, row] });
    const out = await invokeSinkAction(context({ enabled: true, spreadsheet_id: SPREADSHEET }), {
      sink: organisations,
      piece,
      action: action(organisations, 'dissolve'),
      tokens: {
        key: org,
        fields: { organisation_id: org, members: 0, version: 'e3', dissolved: true },
      },
      runtime: sheet.runtime,
    });
    expect(out).toMatchObject({ status: 'ok' });
    const after = sheet.tabs.ocmgr_organisations?.[1] as unknown[];
    expect(after[0]).toBe(org);
    expect(after[header.indexOf('members')]).toBe(0);
    expect(after[header.indexOf('dissolved')]).toBe(true);
    expect(after[header.indexOf('name')]).toBe('old name');
  });

  describe.each([
    { mapping: members, tab: 'ocmgr_members', ops: ['upsert', 'redact', 'merge'] as const },
    { mapping: organisations, tab: 'ocmgr_organisations', ops: ['upsert', 'dissolve'] as const },
  ])('$tab after verification', ({ mapping, tab, ops }) => {
    const header = sheetHeader(mapping);
    const row = (id: string) =>
      header.map((field) => (field === header[0] ? id : `${id}-${field}`));
    async function verified() {
      const sheet = fakeSheets({ [tab]: [header, row('target'), row('other')] });
      expect(await check(sheet, 'key_property_check', mapping)).toMatchObject({ status: 'ok' });
      const grid = sheet.tabs[tab];
      if (!grid) throw new Error('missing tab');
      return { sheet, grid };
    }
    const send = (sheet: ReturnType<typeof fakeSheets>, op: (typeof ops)[number]) =>
      run(
        sheet,
        op,
        {
          key: 'target',
          survivor: 'other',
          fields:
            op === 'dissolve'
              ? { members: 0, dissolved: true }
              : op === 'redact'
                ? { name: null, email: null, redacted: true }
                : { name: 'Updated' },
        },
        mapping,
      );
    for (const op of ops) {
      it(`refuses ${op} after column A moves, even when the key appears absent`, async () => {
        const { sheet, grid } = await verified();
        for (const [i, r] of grid.entries()) r.unshift(i ? 'manual note' : 'Notes');
        const before = structuredClone(grid);
        expect(await send(sheet, op)).toMatchObject({
          status: 'skipped',
          code: 409,
          repairable: true,
        });
        expect(grid).toEqual(before);
      });
      it(`targets only the right row for ${op} after a sort before the read`, async () => {
        const { sheet, grid } = await verified();
        const invoke = sheet.runtime.invoke;
        sheet.runtime.invoke = async (...args) => {
          const result = await invoke(...args);
          // Sorted after the grid bounds were read, before the row lookup.
          if (sheet.asked.at(-1)?.url === `/${SPREADSHEET}`) {
            grid.splice(1, 2, row('other'), row('target'));
            sheet.runtime.invoke = invoke;
          }
          return result;
        };
        expect(await send(sheet, op)).toMatchObject({ status: 'ok', farId: '3' });
        expect(grid[1]).toEqual(row('other'));
        const [field, value] =
          op === 'dissolve'
            ? (['dissolved', true] as const)
            : op === 'merge'
              ? (['merged_into', 'other'] as const)
              : op === 'redact'
                ? (['email', ''] as const)
                : (['name', 'Updated'] as const);
        expect(grid[2]?.[header.indexOf(field)]).toBe(value);
      });
    }
    it('protects manual notes inserted in the mapped columns', async () => {
      const { sheet, grid } = await verified();
      for (const [i, r] of grid.entries())
        r.splice(header.indexOf('name'), 0, i ? 'manual note' : 'Notes');
      const before = structuredClone(grid);
      expect(await send(sheet, 'upsert')).toMatchObject({ status: 'skipped', code: 409 });
      expect(grid).toEqual(before);
    });
    it('does not append a second copy when a key appears before the lookup', async () => {
      const { sheet, grid } = await verified();
      grid.splice(1, 1);
      const invoke = sheet.runtime.invoke;
      sheet.runtime.invoke = async (...args) => {
        const result = await invoke(...args);
        if (sheet.asked.at(-1)?.url === `/${SPREADSHEET}`) grid.push(row('target'));
        return result;
      };
      expect(await send(sheet, 'upsert')).toMatchObject({ status: 'ok', farId: '3' });
      expect(grid.filter((r) => r[0] === 'target')).toHaveLength(1);
      expect(sheet.asked.some((a) => a.url.endsWith(':append'))).toBe(false);
    });
  });

  it('refuses unreadable tab contents instead of creating a header', async () => {
    const sheet = fakeSheets({ ocmgr_members: [HEADER] });
    const invoke = sheet.runtime.invoke;
    sheet.runtime.invoke = async (...args) => {
      const result = await invoke(...args);
      if (result.ok && sheet.asked.at(-1)?.url.includes('/values/')) result.result.body = {};
      return result;
    };
    expect(await check(sheet, 'key_property_create')).toMatchObject({ status: 'retry' });
    expect(sheet.asked.map((r) => r.method)).toEqual(['GET', 'GET']);
  });

  it.each(['check', 'create'])('reserves all three calls before %s', async (op) => {
    const sheet = fakeSheets();
    const pacer = new SheetsPacer(15, () => 0);
    const connection = ctx();
    const invoke = () =>
      invokeSheetAction(connection, {
        sink: members,
        piece,
        op,
        key: '',
        fields: {},
        runtime: sheet.runtime,
        pacer,
      });
    expect((await invoke()).status).toBe(op === 'check' ? 'skipped' : 'ok');
    expect(sheet.asked).toHaveLength(3);
    expect(await invoke()).toMatchObject({ status: 'retry', paced: true });
    expect(sheet.asked).toHaveLength(3);
  });

  it('keeps cleanup repairable when the tab disappears after the last read', async () => {
    const sheet = fakeSheets({ ocmgr_members: [HEADER, ['target', 'Ada']] });
    const invoke = sheet.runtime.invoke;
    sheet.runtime.invoke = async (...args) => {
      if (sheet.asked.at(-1)?.url.endsWith(':getByDataFilter'))
        return { ok: false, error: 'http', httpStatus: 400 };
      return invoke(...args);
    };
    expect(
      await run(sheet, 'redact', { key: 'target', fields: { name: null, redacted: true } }),
    ).toMatchObject({
      status: 'skipped',
      code: 400,
      repairable: true,
    });
    expect(sheet.tabs.ocmgr_members).toEqual([HEADER, ['target', 'Ada']]);
  });

  it('erases every copy, including one added at the end before the lookup', async () => {
    const row = ['target', 'Ada'];
    const sheet = fakeSheets({ ocmgr_members: [HEADER, row, [], row] });
    const invoke = sheet.runtime.invoke;
    sheet.runtime.invoke = async (...args) => {
      const result = await invoke(...args);
      if (sheet.asked.at(-1)?.url === `/${SPREADSHEET}`) sheet.tabs.ocmgr_members?.push([...row]);
      return result;
    };
    expect(
      await run(sheet, 'redact', { key: 'target', fields: { name: null, redacted: true } }),
    ).toMatchObject({ status: 'ok' });
    const copies = (sheet.tabs.ocmgr_members ?? []).filter((r) => r[0] === 'target');
    expect(copies).toHaveLength(3);
    for (const copy of copies) expect(copy[HEADER.indexOf('name')]).toBe('');
  });

  it('paces under the per-minute quota without calling the piece', async () => {
    let clock = 0;
    const pacer = new SheetsPacer(50, () => clock);
    const sheet = fakeSheets({ ocmgr_members: [HEADER] });
    const outcomes = [];
    const pacedCtx = ctx();
    for (let i = 0; i < 40; i++)
      outcomes.push(
        await invokeSheetAction(pacedCtx, {
          sink: members,
          piece,
          op: 'upsert',
          key: `m-${i}`,
          fields: { member_id: `m-${i}`, name: `Person ${i}` },
          runtime: sheet.runtime,
          pacer,
        }),
      );
    const ok = outcomes.filter((o) => o.status === 'ok');
    const waited = outcomes.filter((o) => o.status === 'retry');
    // Three requests per upsert fit thirteen into the forty-request allowance.
    expect(ok).toHaveLength(13);
    expect(waited).toHaveLength(27);
    expect(
      waited.every(
        (o) => o.status === 'retry' && o.paced === true && o.seconds > 0 && o.seconds <= 60,
      ),
    ).toBe(true);
    expect(sheet.asked).toHaveLength(39);
    // An erasure waiting behind a backfill still goes, inside the same minute.
    const erasure = await invokeSheetAction(pacedCtx, {
      sink: members,
      piece,
      op: 'redact',
      key: 'm-0',
      fields: { member_id: 'm-0', name: null, redacted: true },
      runtime: sheet.runtime,
      pacer,
    });
    expect(erasure.status).toBe('ok');
    expect(sheet.asked).toHaveLength(42);
    clock = 60_000;
    expect(
      (
        await invokeSheetAction(pacedCtx, {
          sink: members,
          piece,
          op: 'upsert',
          key: 'm-late',
          fields: { member_id: 'm-late' },
          runtime: sheet.runtime,
          pacer,
        })
      ).status,
    ).toBe('ok');
  });

  it('refuses to search a tab longer than the bounded key read', async () => {
    const rows = [HEADER, ...Array.from({ length: SHEETS_READ_ROWS }, (_, i) => [`m-${i}`])];
    const sheet = fakeSheets({ ocmgr_members: rows });
    expect(
      await run(sheet, 'upsert', { key: 'not-there', fields: { member_id: 'not-there' } }),
    ).toMatchObject({ status: 'skipped', code: 413 });
    expect(sheet.tabs.ocmgr_members).toHaveLength(SHEETS_READ_ROWS + 1);
  });

  it.each(['upsert', 'redact', 'merge', 'dissolve'] as const)(
    'refuses %s when a full key window contains the target but hides another copy',
    async (op) => {
      const mapping = op === 'dissolve' ? organisations : members;
      const header = sheetHeader(mapping);
      const tab = op === 'dissolve' ? 'ocmgr_organisations' : 'ocmgr_members';
      const row = header.map((field) =>
        field === mapping.sink.key_property ? 'target' : `old ${field}`,
      );
      const rows = [
        header,
        row,
        ...Array.from({ length: SHEETS_READ_ROWS - 1 }, (_, i) => [`other-${i}`]),
        [...row],
      ];
      const sheet = fakeSheets({ [tab]: rows });
      expect(
        await invokeSheetAction(ctx(), {
          sink: mapping,
          piece,
          op,
          key: 'target',
          fields: { name: '', redacted: true },
          survivor: 'survivor',
          runtime: sheet.runtime,
          pacer: new SheetsPacer(),
        }),
      ).toMatchObject({ status: 'skipped', code: 413 });
      expect(sheet.asked.every((request) => request.method === 'GET')).toBe(true);
      expect(sheet.tabs[tab]).toEqual(rows);
    },
  );

  it('refuses erasure when trailing empty keys hide a duplicate beyond the window', async () => {
    const row = HEADER.map((field) => (field === 'member_id' ? 'target' : `old ${field}`));
    const rows = [HEADER, row, ...Array.from({ length: SHEETS_READ_ROWS - 1 }, () => []), [...row]];
    const sheet = fakeSheets({ ocmgr_members: rows });
    expect(
      await run(sheet, 'redact', { key: 'target', fields: { name: '', redacted: true } }),
    ).toMatchObject({ status: 'skipped', code: 413 });
    expect(sheet.asked).toHaveLength(1);
    expect(sheet.asked[0]?.query.fields).toBe(
      'sheets(properties(sheetId,title,gridProperties(rowCount)))',
    );
    expect(sheet.tabs.ocmgr_members).toEqual(rows);
  });

  it('names columns past Z and asks only for drive.file', () => {
    expect([1, 26, 27, 52, 703].map(columnLetter)).toEqual(['A', 'Z', 'AA', 'AZ', 'AAA']);
    expect(piece.piece.setup.auth).toMatchObject({
      scopes: ['https://www.googleapis.com/auth/drive.file'],
    });
    expect(
      piece.piece.setup.inputs.find((input) => input.name === 'spreadsheet_id')?.required,
    ).toBe(false);
    for (const mapping of [members, organisations])
      expect(mapping.sink.provision?.config_key).toBe('spreadsheet_id');
  });

  it('creates a spreadsheet with both tabs, through custom_api_call on the full URL', async () => {
    const sheet = fakeSheets({});
    const provision = members.sink.provision?.action;
    if (!provision) throw new Error('no provision');
    const out = await invokeSinkAction(
      context({ enabled: true, organisations_sheet: 'Companies' }),
      { sink: members, piece, action: provision, tokens: {}, runtime: sheet.runtime },
    );
    expect(out).toMatchObject({
      status: 'ok',
      farId: SPREADSHEET,
      response: { body: { spreadsheet_id: SPREADSHEET } },
    });
    expect(sheet.created).toEqual([
      { title: 'Datum community', tabs: ['ocmgr_members', 'Companies'] },
    ]);
    expect(sheet.asked).toHaveLength(1);
  });

  it('tells a connection with no spreadsheet to run verify, before asking Google anything', async () => {
    const sheet = fakeSheets();
    await expect(
      invokeSinkAction(context({ enabled: true }), {
        sink: members,
        piece,
        action: action(members, 'upsert'),
        tokens: { key: 'm-1', fields: { member_id: 'm-1' } },
        runtime: sheet.runtime,
      }),
    ).rejects.toThrow(/sink verify/);
    expect(sheet.asked).toHaveLength(0);
  });

  /*
   * Google can answer 404 for a spreadsheet outside the drive.file grant. That is
   * not the 404 `verify` reads as "no header yet" (which would try to write
   * one): it is a 403 naming the repair.
   */
  it('answers an unreachable spreadsheet with a 403 that names the repair', async () => {
    const sheet = fakeSheets({ ocmgr_members: [] }, { unreachable: true });
    const out = await check(sheet, 'key_property_check');
    expect(out).toMatchObject({ status: 'skipped', code: 403 });
    expect(out.status === 'skipped' && out.reason).toMatch(/drive\.file/);
    expect(out.status === 'skipped' && out.reason).toContain('original Google account and app');
    expect(out.status === 'skipped' && out.reason).toContain('"spreadsheet_id":null');
    expect(
      await invokeSheetAction(ctx(), {
        sink: members,
        piece,
        op: 'upsert',
        key: 'm-1',
        fields: { member_id: 'm-1' },
        runtime: sheet.runtime,
        pacer: new SheetsPacer(),
      }),
    ).toMatchObject({ status: 'skipped', code: 403 });
  });
});

describe('a worker with no capacity for a sheet call', () => {
  it.each(['upsert', 'provision'] as const)(
    'holds the %s back without saying the vendor asked',
    async (op) => {
      const outcome = await invokeSheetAction(ctx(), {
        sink: members,
        piece,
        op,
        key: 'm1',
        fields: {},
        runtime: { invoke: async () => ({ ok: false, error: 'capacity' }) },
      } as never);
      expect(outcome).toMatchObject({ status: 'retry', paced: true });
      expect(JSON.stringify(outcome)).not.toContain('vendor');
    },
  );
});
