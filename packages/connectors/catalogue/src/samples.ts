/**
 * The sample-payload test runner ADR 0020 requires: every mapping carries
 * recorded rows and what they must produce, and the runner executes them
 * through the same `applyRecord` the importer uses.
 *
 * The samples live in the YAML rather than in a `.test.ts` beside it on
 * purpose. A mapping is data — a customer may edit one, and the `map-source`
 * skill may write one — and the assertion that it still emits what it claims
 * has to travel in the same file, or the next person to add a column has a
 * mapping with no test and no reason to notice.
 *
 * Pure: returns failures rather than throwing, so vitest and the CLI can
 * render them.
 */
import { type ApplyContext, applyRecord, planFor } from './apply.js';
import { applyJsonRecord, configureMapping } from './json.js';
import type { Mapping, MappingSample } from './schema.js';

export interface SampleFailure {
  sample: string;
  message: string;
}

const CTX: ApplyContext = {
  connectionId: 'sample-connection',
  ingestRunId: 'sample-run',
  observedAt: '2026-09-07T00:00:00.000Z',
};

export function runSample(original: Mapping, sample: MappingSample): SampleFailure[] {
  const mapping = configureMapping(original, sample.config);
  const failures: SampleFailure[] = [];
  const fail = (message: string): void => {
    failures.push({ sample: sample.name, message });
  };
  const stream = mapping.streams[sample.stream];
  if (stream === undefined) {
    fail(`stream ${sample.stream} does not exist`);
    return failures;
  }

  const headers = Object.keys(sample.row);
  const row = headers.map((h) => sample.row[h] ?? '');
  const plan = planFor(stream, headers);
  const out =
    sample.json === undefined
      ? applyRecord(mapping, sample.stream, row, CTX, { plan })
      : applyJsonRecord(mapping, sample.stream, sample.json, CTX, undefined, {
          readAttribution: true,
        });

  const { expect } = sample;
  if (expect.externalId !== undefined && out.externalId !== expect.externalId) {
    fail(`externalId: expected ${expect.externalId}, got ${out.externalId ?? '(dropped)'}`);
  }

  for (const want of expect.fragments ?? []) {
    const got = out.fragments.find(
      (f) => f.field === want.field && f.value === want.value && f.verified === want.verified,
    );
    if (got === undefined) {
      const sameField = out.fragments
        .filter((f) => f.field === want.field)
        .map((f) => `${f.value}${f.verified ? ' (verified)' : ''}`);
      fail(
        `expected ${want.field}=${want.value}${want.verified ? ' verified' : ''}; ` +
          `the row produced ${sameField.length === 0 ? 'nothing for that field' : sameField.join(', ')}`,
      );
    }
  }

  for (const field of expect.absentFields ?? []) {
    const present = out.fragments.filter((f) => f.field === field);
    if (present.length > 0) {
      fail(`expected no ${field}, got ${present.map((f) => f.value).join(', ')}`);
    }
  }

  for (const [key, value] of Object.entries(expect.custom ?? {})) {
    const got = out.custom.find((c) => c.key === key);
    if (got === undefined) {
      fail(`expected a custom value under ${key}; got ${out.custom.map((c) => c.key).join(', ')}`);
    } else if (got.value !== value) {
      fail(`custom ${key}: expected ${value}, got ${got.value}`);
    }
  }

  const wantActivity = expect.activity;
  if (wantActivity !== undefined) {
    const activity = out.activities[0];
    if (activity === undefined) {
      fail('expected an activity, got none');
    } else {
      const checks: Array<[string, string | undefined, string | undefined]> = [
        ['externalId', wantActivity.externalId, activity.externalId],
        ['type', wantActivity.type, activity.type],
        ['occurredAt', wantActivity.occurredAt, activity.occurredAt],
        ['identityExternalId', wantActivity.identityExternalId, activity.identityExternalId],
        ['ref', wantActivity.ref, activity.ref],
      ];
      for (const [name, want, got] of checks) {
        if (want !== undefined && want !== got) {
          fail(`activity.${name}: expected ${want}, got ${got ?? '(none)'}`);
        }
      }
      if (
        wantActivity.context !== undefined &&
        JSON.stringify(wantActivity.context) !== JSON.stringify(activity.context)
      )
        fail(`activity.context differs from the declared sample`);
      if (
        wantActivity.attribution !== undefined &&
        JSON.stringify(wantActivity.attribution ?? null) !==
          JSON.stringify(activity.attribution ?? null)
      )
        fail(
          `activity.attribution: expected ${JSON.stringify(wantActivity.attribution)}, got ${JSON.stringify(activity.attribution ?? null)}`,
        );
      if (wantActivity.payload !== undefined) {
        const sorted = (value: Record<string, unknown>) =>
          JSON.stringify(
            Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))),
          );
        const got = sorted(activity.payload ?? {});
        const want = sorted(wantActivity.payload);
        if (got !== want) fail(`activity.payload: expected ${want}, got ${got}`);
      }
    }
  }

  return failures;
}

export function runSamples(mapping: Mapping): SampleFailure[] {
  return mapping.samples.flatMap((s) => runSample(mapping, s));
}
