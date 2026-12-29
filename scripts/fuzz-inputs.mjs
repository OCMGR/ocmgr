/**
 * Local, generated examples for input round trips. No services or user data.
 * pnpm --filter @ocmgr/connector-catalogue... build
 * node --import tsx scripts/fuzz-inputs.mjs [seed] [iterations]
 * Reports the smallest observed counterexample per check and exits 1 on mismatches.
 */
import { isDeepStrictEqual } from 'node:util';
import { csvHeader, csvUploadBatches } from '../apps/web/src/lib/csv-upload.ts';
import { decodeFilter, encodeFilter } from '../apps/web/src/lib/filter-url.ts';
import { toBuilderRoot, toFilter } from '../apps/web/src/lib/segment-filter.ts';
import { isoDate } from '../packages/cli/src/date-flag.ts';
import {
  applyRecord,
  loadCatalogue,
  planHeaders,
  proposalFor,
  TRANSFORMS,
} from '../packages/connectors/catalogue/src/index.ts';
import { savedPlan } from '../packages/connectors/csv/src/columns.ts';
import { customFieldValueProblem } from '../packages/core/src/custom-field-value.ts';
import {
  parseOrganisationFilter,
  safeParseOrganisationFilter,
} from '../packages/core/src/organisation-filter.ts';
import {
  MAX_FILTER_DEPTH,
  parseSegmentFilter,
  safeParseSegmentFilter,
} from '../packages/core/src/segment-filter.ts';

const seed = Number(process.argv[2] ?? 181);
const iterations = Number(process.argv[3] ?? 5000);
if (!Number.isSafeInteger(seed) || !Number.isSafeInteger(iterations) || iterations < 1) {
  throw new Error('Expected an integer seed and a positive integer iteration count.');
}
let state = seed >>> 0;
function below(n) {
  state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  return Math.floor((state / 2 ** 32) * n);
}
const pick = (values) => values[below(values.length)];
const results = new Map();
// Remember the generated input before calling the code under test.
let example;
function testing(name, input, expected = 'no exception') {
  example = { name, input, expected };
}
function check(name, input, expected, actual) {
  const result = results.get(name) ?? { checked: 0, failed: 0 };
  results.set(name, result);
  result.checked++;
  if (isDeepStrictEqual(actual, expected)) return;
  result.failed++;
  if (!result.example || JSON.stringify(input).length < JSON.stringify(result.example.input).length)
    result.example = { input, expected, actual: actual === undefined ? 'undefined' : actual };
  process.exitCode = 1;
}

const words = ['Acme', '東京', 'Zoë', 'A, B', 'B "C"', '🎯', '007', 'a+b', 'A & B'];
function filter(depth, language) {
  const op = depth === 1 ? 'leaf' : pick(['leaf', 'all', 'any', 'not']);
  if (op === 'leaf' && language === 'organisation')
    return { field: 'organisation.search', op: 'contains', value: pick(words) };
  if (op === 'leaf')
    return { field: 'contact.company', op: pick(['is', 'contains']), value: pick(words) };
  if (op === 'not') return { not: filter(depth - 1, language) };
  return { [op]: Array.from({ length: 1 + below(3) }, () => filter(depth - 1, language)) };
}

function checkFilters(language, parse, validate) {
  const input = filter(MAX_FILTER_DEPTH, language);
  testing(`${language} filter URL`, input, input);
  const tree = parse(input);
  check(`${language} filter URL`, tree, tree, decodeFilter(encodeFilter(tree), language));
  testing(`Reopened ${language} filter validates`, tree, true);
  const rebuilt = toFilter(toBuilderRoot(tree));
  const parsed = validate(rebuilt);
  check(
    `Reopened ${language} filter validates`,
    tree,
    true,
    parsed.ok || { rebuilt, problems: parsed.problems },
  );
}

const catalogue = loadCatalogue();
function checkMapping() {
  // Use distinct values so a change in alias selection is visible in the external ID.
  const row = {
    [pick(['Email', 'Email Address'])]: 'ada@home.test',
    [pick(['primary_email', 'Primary Email', 'primaryEmail'])]: 'ada@work.test',
    full_name: pick(words),
    segment_names: 'Friends',
  };
  const headers = Object.keys(row);
  for (let i = headers.length - 1; i > 0; i--) {
    const j = below(i + 1);
    [headers[i], headers[j]] = [headers[j], headers[i]];
  }
  const file = 'members.csv';
  testing('Auto and exact mapping prefer the same alias', { headers, row });
  const { mapping, stream, columns } = proposalFor(catalogue.byId.values(), headers);
  const config = { columns: [{ file, mapping, stream, assignments: columns }] };
  const accepted = savedPlan(config, file, headers, catalogue);
  const ctx = { connectionId: 'csv', ingestRunId: 'test', observedAt: '2026-01-01T00:00:00Z' };
  function id(order, plan) {
    return applyRecord(
      accepted.mapping,
      stream,
      order.map((key) => row[key]),
      ctx,
      { plan },
    ).externalId;
  }
  const exact = planHeaders(headers, accepted.stream.columns);
  const chosen = id(headers, accepted.plan);
  check('Auto and exact mapping prefer the same alias', headers, id(headers, exact), chosen);
  testing('Saved plan survives column reorder', headers, chosen);
  const reversed = [...headers].reverse();
  check(
    'Saved plan survives column reorder',
    headers,
    chosen,
    id(reversed, savedPlan(config, file, reversed, catalogue).plan),
  );
}

function checkResourceId() {
  const id = pick([null, `EV-${below(1000)}`]);
  const path = id ? `/scheduled_events/${id}` : '';
  const uri = `https://api.calendly.com${path}${pick(['', '/'])}${pick(['', '?page=1', '#details'])}`;
  testing('Last path segment as event ID', uri, id);
  check('Last path segment as event ID', uri, id, TRANSFORMS.last_segment(uri));
}

function checkProfile() {
  const [transform, path] = pick([
    ['github_ref', 'github.com/'],
    ['linkedin_ref', 'www.linkedin.com/in/'],
    ['twitter_ref', 'x.com/'],
  ]);
  const login = `person${below(100000)}`;
  const scheme = Array.from(pick(['http', 'https']), (c) => (below(2) ? c.toUpperCase() : c)).join(
    '',
  );
  const url = `${scheme}://${path}${login}${pick(['', '/', '?ref=csv'])}`;
  const convert = TRANSFORMS[transform];
  testing('Profile URL and login agree', { transform, url, login });
  check('Profile URL and login agree', { transform, url }, convert(login), convert(url));
}

const pad = (n) => String(n).padStart(2, '0');
function checkDates() {
  const year = 1990 + below(60);
  const month = 1 + below(12);
  const day = 1 + below(28);
  const hour = below(24);
  const min = below(60);
  const wall = Date.UTC(year, month - 1, day, hour, min);
  const hours = below(13);
  const minutes = pick([0, 0, 30, 45]);
  const sign = pick([-1, 1]);
  const offset = sign * (hours * 60 + minutes);
  const expected = new Date(wall - offset * 60_000).toISOString();
  const twelve = below(2);
  const time = twelve
    ? `${hour % 12 || 12}:${pad(min)} ${hour < 12 ? 'AM' : 'PM'}`
    : `${pad(hour)}:${pad(min)}`;
  const suffix =
    pick([pad(hours), String(hours)]) + (minutes === 0 && below(2) ? '' : `:${pad(minutes)}`);
  const date = pick([`${month}/${day}/${year}`, `${year}-${pad(month)}-${pad(day)}`]);
  const input = `${date} ${time} ${sign < 0 ? '-' : '+'}${suffix}`;
  let actual;
  try {
    actual = isoDate(input, '--since');
  } catch (error) {
    actual = error.message;
  }
  check('CLI timestamp offset', input, expected, actual);
  testing('CSV timestamp offset', input, expected);
  check('CSV timestamp offset', input, expected, TRANSFORMS.datetime(input));

  const y = below(pick([100, 10000]));
  const d = 1 + below(31);
  const value = `${String(y).padStart(4, '0')}-${pad(month)}-${pad(d)}`;
  // Use an independent calendar calculation. Date.UTC shifts years 0–99 into the 1900s.
  const probe = new Date(0);
  probe.setUTCFullYear(y, month - 1, d);
  testing(
    'Calendar day as custom date',
    value,
    y > 0 && probe.toISOString().slice(0, 10) === value,
  );
  check(
    'Calendar day as custom date',
    value,
    y > 0 && probe.toISOString().slice(0, 10) === value,
    customFieldValueProblem('date', value) === undefined,
  );
}

async function checkCsv() {
  const headers = Array.from({ length: 1 + below(6) }, (_, i) => `Col ${i} ${pick(words)}`);
  const rows = Array.from({ length: 1 + below(8) }, () =>
    headers.map(() => pick([...words, '', 'line\nbreak', 'a\r\nb', ' '])),
  );
  const eol = pick(['\n', '\r\n', '\r']);
  const quote = (s) => `"${s.replaceAll('"', '""')}"`;
  const data = [headers, ...rows].map((row) => row.map(quote).join(',')).join(eol);
  const content = pick(['', '\uFEFF']) + data + pick(['', eol]);
  testing('CSV preview', content, headers);
  const file = new File([content], 'members.csv');
  const preview = await csvHeader(file).catch((error) => error.message);
  check('CSV preview', content, headers, preview);
  testing('CSV upload', content, [headers, ...rows]);
  const upload = await csvUploadBatches(file)
    .then((batches) => [batches[0]?.headers, ...batches.flatMap((b) => b.rows)])
    .catch((error) => error.message);
  check('CSV upload', content, [headers, ...rows], upload);
}

for (let i = 0; i < iterations; i++) {
  example = undefined;
  try {
    checkFilters('member', parseSegmentFilter, safeParseSegmentFilter);
    checkFilters('organisation', parseOrganisationFilter, safeParseOrganisationFilter);
    checkMapping();
    checkResourceId();
    checkProfile();
    checkDates();
    await checkCsv();
  } catch (error) {
    if (!example) throw new Error(`seed ${seed}, iteration ${i}`, { cause: error });
    check(example.name, example.input, example.expected, { threw: String(error) });
  }
}
console.log(JSON.stringify({ seed, iterations, results: Object.fromEntries(results) }, null, 2));
