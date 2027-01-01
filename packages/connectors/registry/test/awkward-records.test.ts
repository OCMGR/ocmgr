/// <reference lib="es2024.string" />
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import calendly from '../../../pieces/host/test/awkward-cases/calendly.js';
import hubspot from '../../../pieces/host/test/awkward-cases/hubspot.js';
import posthog from '../../../pieces/host/test/awkward-cases/posthog.js';
import reddit from '../../../pieces/host/test/awkward-cases/reddit.js';
import typeform from '../../../pieces/host/test/awkward-cases/typeform.js';
import youtube from '../../../pieces/host/test/awkward-cases/youtube.js';
import zoom from '../../../pieces/host/test/awkward-cases/zoom.js';
import bettermode from '../../bettermode/test/awkward-case.js';
import bevy from '../../bevy/test/awkward-case.js';
import circle from '../../circle/test/awkward-case.js';
import csv from '../../csv/test/awkward-case.js';
import dev from '../../dev/test/awkward-case.js';
import discord from '../../discord/test/awkward-case.js';
import discourse from '../../discourse/test/awkward-case.js';
import flarum from '../../flarum/test/awkward-case.js';
import gainsightcc from '../../gainsight-cc/test/awkward-case.js';
import generic from '../../generic/test/awkward-case.js';
import github from '../../github/test/awkward-case.js';
import gradual from '../../gradual/test/awkward-case.js';
import luma from '../../luma/test/awkward-case.js';
import meetup from '../../meetup/test/awkward-case.js';
import slack from '../../slack/test/awkward-case.js';
import stackoverflow from '../../stackoverflow/test/awkward-case.js';
import vanilla from '../../vanilla/test/awkward-case.js';
import verint from '../../verint/test/awkward-case.js';
import { CONNECTORS } from '../src/index.js';
import type { Case, Output } from './awkward.js';
import registry, { registryTransport } from './awkward-case.js';
import { first, inputs, second, third } from './awkward-inputs.js';

const cases: Case[] = [
  registry,
  bettermode,
  bevy,
  circle,
  csv,
  dev,
  discord,
  discourse,
  flarum,
  gainsightcc,
  generic,
  github,
  gradual,
  luma,
  meetup,
  slack,
  stackoverflow,
  vanilla,
  verint,
  calendly,
  hubspot,
  posthog,
  reddit,
  typeform,
  youtube,
  zoom,
].flat();
vi.mock('@ocmgr/egress', async (original) => ({
  ...(await original<typeof import('@ocmgr/egress')>()),
  fetchForKind: () =>
    ((input, init) => registryTransport.fetch(input, init)) satisfies typeof fetch,
}));
const EXEMPT: Record<string, string> = {
  bigquery: 'Write-only warehouse',
  segment: 'Write-only analytics',
  amplitude: 'Write-only analytics',
  mixpanel: 'Write-only analytics',
  'posthog-analytics': 'Write-only analytics',
  'piece:salesforce': 'Write-only CRM',
  'piece:s3': 'Write-only object storage',
  'piece:snowflake': 'Write-only warehouse',
  'piece:postgres': 'Write-only database',
  'piece:google-sheets': 'Write-only spreadsheet',
  ...Object.fromEntries(
    Object.keys(CONNECTORS)
      .filter((k) => k.startsWith('fixture-'))
      .map((k) => [k, 'Synthetic fixture']),
  ),
};
const label = (c: Case) => [c.kind, c.variant].filter(Boolean).join('/');
interface IdRows {
  activities: unknown[];
  fragments: unknown[];
}
interface Group {
  inputs: string[];
  walk: IdRows;
  hook: IdRows;
}
const saved: Record<string, Group[]> = JSON.parse(
  readFileSync(new URL('./awkward-ids.json', import.meta.url), 'utf8'),
);
it('covers every registry key and has exactly one baseline per case', () => {
  expect([...new Set(cases.map((c) => c.kind)), ...Object.keys(EXEMPT)].sort()).toEqual(
    Object.keys(CONNECTORS).sort(),
  );
  expect(cases.map(label).sort()).toEqual(Object.keys(saved).sort());
});

// To add a connector, run this test against the unchanged implementation.
// Copy only its received rows from the ID diff into awkward-ids.json by hand.
// Equal results share a list of inputs. Repeated adjacent tuples are counted,
// never deduplicated. Keep the two transports separate even when identical.
function runs(rows: unknown[]) {
  const out: { count: number; row: unknown }[] = [];
  for (const row of rows) {
    const last = out.at(-1);
    if (last && JSON.stringify(last.row) === JSON.stringify(row)) last.count++;
    else out.push({ count: 1, row });
  }
  return out.map(({ row, count }) => (count === 1 ? row : { count, row }));
}
function snapshotIds(o: Output) {
  const ids = (pages: Output['walk'] | Output['hook']) => ({
    activities: runs(
      pages.flatMap((p) =>
        p.activities.map(({ externalId, identityExternalId, previousExternalIds }) => [
          externalId,
          identityExternalId,
          previousExternalIds ?? null,
        ]),
      ),
    ),
    fragments: runs(
      pages.flatMap((p) =>
        p.fragments.map((f) =>
          f.field === 'joined_at' ? [f.externalId, f.field, f.value] : f.externalId,
        ),
      ),
    ),
  });
  return {
    walk: ids(o.walk),
    hook: ids(o.hook),
    outcomes: o.walk.flatMap(
      (p) => p.outcomes?.map((v) => [v.key, 'externalId' in v ? v.externalId : null]) ?? [],
    ),
    migration: o.migration?.flatMap((p) =>
      p.records.map((r) => [r.id, r.contactId, r.attributes.joined_at ?? null]),
    ),
  };
}
function snapshot(results: Map<string, Output>, thirdOnly?: Output) {
  const groups = new Map<string, string[]>();
  for (const [name, o] of results) {
    const key = JSON.stringify({
      ...snapshotIds(o),
      ...(name === 'overlap' && thirdOnly ? { thirdOnly: snapshotIds(thirdOnly) } : {}),
    });
    groups.set(key, [...(groups.get(key) ?? []), name]);
  }
  return [...groups].map(([key, inputs]) => ({ inputs, ...JSON.parse(key) }));
}
// Split grouped snapshots before applying a presence change to just one input.
// At most one direction per input. An addition can only restore a previously
// stopped walk, and its rows must equal the frozen single-record control.
function byInput(groups: Group[]) {
  return new Map(
    groups.flatMap(({ inputs, ...rows }) =>
      inputs.map((input) => [input, structuredClone(rows)] as const),
    ),
  );
}
function expectedIds(c: Case) {
  const frozen = byInput(saved[label(c)] ?? []);
  const directions = new Map<string, string>();
  const used = new Set<string>();
  for (const change of c.changes ?? []) {
    const { input, source, action, reason } = change;
    const key = `${input}/${source}`;
    const rows = frozen.get(input)?.[source];
    if (
      !rows ||
      used.has(key) ||
      !reason.trim() ||
      (directions.has(input) && directions.get(input) !== action) ||
      !(change.activities?.length || change.fragments?.length)
    )
      throw Error(`Invalid presence change for ${key}`);
    used.add(key);
    directions.set(input, action);
    for (const field of ['activities', 'fragments'] as const) {
      const changes = change[field] ?? [];
      if (action === 'add') {
        expect(rows[field], key).toEqual([]);
        expect(runs(changes), key).toEqual(frozen.get('literal')?.[source][field]);
        rows[field] = runs(changes);
      } else {
        const all = rows[field].flatMap((row) =>
          row && typeof row === 'object' && 'count' in row && 'row' in row
            ? Array(Number(row.count)).fill(row.row)
            : [row],
        );
        for (const removed of changes) {
          // Of two equal rows, the later one is the repeat.
          const index = all.map((row) => JSON.stringify(row)).lastIndexOf(JSON.stringify(removed));
          if (index < 0) throw Error(`Absent frozen row for ${key}: ${JSON.stringify(removed)}`);
          all.splice(index, 1);
        }
        rows[field] = runs(all);
      }
    }
  }
  return frozen;
}
function strings(value: unknown, path = '', out: { path: string; value: string }[] = []) {
  if (typeof value === 'string') out.push({ path, value });
  if (value && typeof value === 'object')
    for (const [key, child] of Object.entries(value)) strings(child, `${path}.${key}`, out);
  return out;
}
const unique = <T>(a: T[]) => [...new Set(a)].sort();
function records(o: Output, source: 'walk' | 'hook') {
  const records = o[source].flatMap((p) =>
    p.activities.map((a) => ({ id: a.externalId, time: a.occurredAt })),
  );
  if (source === 'walk') {
    for (const p of o.walk)
      for (const v of p.outcomes ?? []) records.push({ id: v.key, time: v.at });
    for (const p of o.migration ?? [])
      for (const r of p.records) records.push({ id: r.id, time: r.occurredAt ?? '' });
  }
  return records;
}
for (const c of cases)
  describe(label(c), () => {
    const results = new Map<string, Output>();
    // Keep the independent third-row control with overlap in the baseline.
    // Even a failed walk must be compared with all three expected IDs.
    let thirdOnly: Output | undefined;
    beforeAll(async () => {
      for (const [key, input] of Object.entries(inputs(c))) results.set(key, await c.read(input));
      if (results.has('overlap')) thirdOnly = await c.read({ rows: [third], size: 5 });
    }, 30000);
    function result(name: string) {
      const o = results.get(name);
      if (!o) throw Error(`Missing input ${name}`);
      return o;
    }
    const paths: ('walk' | 'hook')[] = c.hookOnly
      ? ['hook']
      : CONNECTORS[c.kind]?.handleWebhook && !c.unrelatedHook
        ? ['walk', 'hook']
        : ['walk'];
    function ids(name: string, source: 'walk' | 'hook') {
      const o = name === 'third' && thirdOnly ? thirdOnly : result(name);
      return unique(
        c.profileOnly
          ? o[source].flatMap((p) => p.fragments.map((f) => f.externalId))
          : records(o, source).map((a) => a.id),
      );
    }
    it('IDs match the original walk and webhook', () => {
      const actual = snapshot(results, thirdOnly);
      if (!saved[label(c)]) expect(actual).toEqual([]);
      const expected = expectedIds(c);
      const received = byInput(actual);
      expect([...received.keys()].sort()).toEqual([...expected.keys()].sort());
      for (const [input, rows] of expected) expect.soft(received.get(input), input).toEqual(rows);
    });
    if (c.kind !== 'enrichment') {
      it('returns the expected record kinds on a valid input', () => {
        const o = result('literal');
        expect(o.errors).toEqual([]);
        if (c.profileOnly)
          expect(
            [...o.walk, ...o.hook].flatMap((p) => p.activities),
            c.profileOnly,
          ).toEqual([]);
        if (c.hookOnly)
          expect(
            o.walk.flatMap((p) => p.activities),
            c.hookOnly,
          ).toEqual([]);
        if (c.unrelatedHook) {
          expect(
            o.hook.flatMap((p) => p.activities),
            c.unrelatedHook,
          ).toEqual([]);
          if (!c.variant)
            expect(
              o.hook.flatMap((p) => p.attendance ?? []),
              c.unrelatedHook,
            ).toHaveLength(1);
        }
        for (const source of paths)
          expect(ids('literal', source).length, source).toBeGreaterThan(0);
      });
    }
    if (!c.profileOnly && c.kind !== 'enrichment') {
      it('1 precise time', () => {
        for (const source of paths) {
          const times = (key: string) => unique(records(result(key), source).map((a) => a.time));
          const seconds = c.exception?.check === 1;
          if (c.exception?.check === 1)
            expect(times('literal'), c.exception.provider).not.toEqual([first.time]);
          const a = seconds ? '2026-02-20T09:10:11.000Z' : first.time;
          const b = seconds ? a : second.time;
          for (const [input, expected] of [
            ['literal', [a]],
            ['offset', [a]],
            ['precise', unique([a, b])],
            ['second', [b]],
            ['micro', [b]],
          ] as const) {
            expect.soft(times(input), `${source} ${input}`).toEqual(expected);
          }
          // Bind each timestamp to its own ID, so swapping the two records also fails.
          const pair = records(result('precise'), source);
          for (const [input, time] of [
            ['literal', a],
            ['second', b],
          ] as const) {
            for (const id of ids(input, source))
              expect
                .soft(
                  pair.filter((r) => r.id === id).map((r) => r.time),
                  `${source} ${id}`,
                )
                .toContain(time);
          }
        }
      });
      it('2 unusable time', () => {
        for (const name of ['impossible', 'blank', 'missing']) {
          const o = result(name);
          for (const source of paths) {
            const errors = o.errors.filter((e) => e.startsWith(source));
            if (c.stop?.inputs.includes(name) && (source === 'walk' || c.hookOnly)) {
              expect(errors).toHaveLength(1);
              expect(errors[0], c.stop.reason).toMatch(c.stop.error);
              expect(records(o, source)).toEqual([]);
              continue;
            }
            if (source === 'walk') expect.soft(errors, name).toEqual([]);
            const expected = records(result('second'), source);
            expect(expected.length).toBeGreaterThan(0);
            expect.soft(records(o, source), `${source} ${name}`).toEqual(expected);
          }
        }
      });
    }
    it('3 blank values and fallback', () => {
      for (const [name, o] of results) {
        const emitted = ({
          nextCursor: _cursor,
          pieceStore: _store,
          ...page
        }: {
          nextCursor?: unknown;
          pieceStore?: unknown;
        }) => page;
        const fields = strings({
          ...o,
          walk: o.walk.map(emitted),
          hook: o.hook.map(emitted),
          errors: [],
        }).filter((x) => /\.(name|title|handle|value)$/i.test(x.path));
        expect
          .soft(
            fields.filter((f) => !f.value.trim()),
            name,
          )
          .toEqual([]);
        if (!['spaces', 'empty', 'null'].includes(name)) continue;
        if (c.fallback) {
          const names = [...o.walk, ...o.hook].flatMap((p) =>
            p.fragments.filter((f) => f.field === 'name').map((f) => f.value),
          );
          expect.soft(unique(names), name).toEqual([first.fallback]);
        }
        if (o.enrichment)
          expect.soft(strings(o.enrichment.apollo).map((f) => f.value)).toContain(first.fallback);
      }
    });
    if (c.kind !== 'enrichment')
      it('4 literal words', () => {
        const o = result('literal');
        expect(o.errors).toEqual([]);
        // Fragment order can change when a sibling field is dropped. Compare by field.
        const content = (output: Output) => {
          const pages = (rows: Output['walk'] | Output['hook']) =>
            rows.map((p) => ({
              activities: p.activities,
              events: p.events,
              crmAssertions: p.crmAssertions,
              fragments: p.fragments.map((f) => ({ field: f.field, value: f.value })),
            }));
          return strings({
            walk: pages(output.walk),
            hook: pages(output.hook),
            migration: output.migration,
          });
        };
        const fields = content(o);
        // Every position that normally carries a name or title should still carry it.
        // A good event title cannot conceal a lost activity title, or vice versa.
        const control = result('control');
        expect(control.errors).toEqual([]);
        for (const source of paths) {
          for (const field of ['name', 'title'] as const) {
            const values = (output: Output) =>
              output[source].flatMap((p) =>
                p.fragments.filter((f) => f.field === field).map((f) => f.value),
              );
            const normal = field === 'name' ? 'River Chen' : 'Workshop';
            const expected = values(control)
              .filter((v) => v === normal)
              .map(() => first[field]);
            if (field === 'title' && c.jobTitlePlaceholder) {
              expect(expected.length, source).toBeGreaterThan(0);
              expect(values(o), c.jobTitlePlaceholder).toEqual([]);
              continue;
            }
            if (expected.length)
              expect
                .soft(
                  values(o).filter((v) => v === first[field]),
                  `${source} ${field}`,
                )
                .toEqual(expected);
          }
        }
        const actual = new Map(fields.map((f) => [f.path, f.value]));
        for (const f of content(control)) {
          if (f.path.includes('.fragments.')) continue;
          if (f.value === 'River Chen') expect.soft(actual.get(f.path), f.path).toBe(first.name);
          if (f.value === 'Workshop') expect.soft(actual.get(f.path), f.path).toBe(first.title);
        }
        if (c.name)
          expect
            .soft(
              fields.filter((f) => /\.(name|value)$/.test(f.path)).map((f) => f.value),
              'name',
            )
            .toContain(first.name);
        if (c.title && !c.jobTitlePlaceholder)
          expect
            .soft(
              fields.filter((f) => /\.(title|value)$/.test(f.path)).map((f) => f.value),
              'title',
            )
            .toContain(first.title);
      });
    it('5 well-formed text', () => {
      const broken = [];
      // Overlong titles can be rejected outright. The companion profile input
      // keeps the ordinary title and must still complete at every boundary.
      for (const [name, o] of results)
        if (name.startsWith('profile')) expect.soft(o.errors, name).toEqual([]);
      if (c.kind === 'piece:typeform') {
        // The all-forms listing caps titles at 1,000. Webhooks map /definition/title directly.
        expect(result('edge1000').hook[0]?.activities[0]?.payload.title).toBe(
          `${'T'.padEnd(999, 'x')}🙂tail`,
        );
      }
      if (c.kind === 'enrichment') {
        for (const adapter of ['apollo', 'pdl', 'mcp']) {
          expect(
            strings(result('profile64').enrichment?.[adapter]).some((s) => s.value.includes('🙂')),
            adapter,
          ).toBe(true);
        }
      }
      for (const [name, o] of results)
        for (const s of strings({ ...o, errors: [] }))
          if (!s.value.isWellFormed()) broken.push([name, s.path, s.value.slice(-10)]);
      expect(broken).toEqual([]);
    });
    if (c.kind !== 'enrichment') {
      it('6 repeats, pagination and reverse order', () => {
        for (const name of ['twice', 'pages', 'overlap', 'reverse', 'precise']) {
          const o = result(name);
          const stop = c.repeatStops?.find((s) => s.inputs.includes(name));
          expect.soft(o.errors, stop?.reason ?? name).toEqual(stop ? [`walk ${stop.error}`] : []);
          for (const source of paths) {
            if (stop && source === 'walk') continue;
            const pair = name === 'reverse' || name === 'precise';
            const expected = ids('literal', source);
            expect(expected.length, source).toBeGreaterThan(0);
            if (pair || name === 'overlap') expected.push(...ids('second', source));
            if (name === 'overlap') {
              expect(thirdOnly?.errors, 'third').toEqual([]);
              const last = ids('third', source);
              expect(last.length, source).toBeGreaterThan(0);
              expected.push(...last);
            }
            expect.soft(ids(name, source), `${source} ${name}`).toEqual(unique(expected));
            if (c.newest && pair)
              expect
                .soft(
                  o.walk.flatMap(
                    (p) => p.eventRosters?.flatMap((r) => r.listed.map((v) => v.status)) ?? [],
                  ),
                  name,
                )
                .toEqual(['no']);
          }
        }
      });
      it('7 spelling', () => {
        for (const source of paths)
          for (const name of c.spelling ? ['offset', 'case'] : ['offset']) {
            expect(result(name).errors).toEqual([]);
            expect(ids('literal', source).length).toBeGreaterThan(0);
            const e = c.exception;
            if (e?.check === 7 && source === e.source && name === e.input) {
              expect(ids(name, source).length).toBeGreaterThan(0);
              expect(ids(name, source), e.known).not.toEqual(ids('literal', source));
            } else expect(ids(name, source), `${source} ${name}`).toEqual(ids('literal', source));
          }
      });
      if (paths.length === 2)
        it('8 walk and webhook', () => {
          for (const name of [
            'literal',
            'second',
            'precise',
            'offset',
            'micro',
            'reverse',
            ...(c.spelling ? ['case'] : []),
          ]) {
            const o = result(name);
            const hooked = ids(name, 'hook');
            expect(hooked.length, name).toBeGreaterThan(0);
            // A deliberately refused walk has no peer for the delivery. Require
            // the exact refusal and compare the delivery to each individual walk.
            const stop = c.repeatStops?.find((s) => s.inputs.includes(name));
            if (stop) expect(o.errors, stop.reason).toEqual([`walk ${stop.error}`]);
            // Vanilla reactions are a separate collection, outside a discussion delivery.
            const walked =
              c.kind === 'vanilla'
                ? unique(
                    (stop ? [...result('literal').walk, ...result('second').walk] : o.walk).flatMap(
                      (p) =>
                        p.activities
                          .filter((a) => a.type !== 'vanilla.reaction.added')
                          .map((a) => a.externalId),
                    ),
                  )
                : ids(name, 'walk');
            expect.soft(hooked, name).toEqual(walked);
          }
        });
    }
  });
