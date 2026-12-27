import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AnalyticsSinkConfig,
  builtinSinkDir,
  parseSinkMapping,
  WarehouseActivityConfig,
  WarehouseMemberConfig,
} from '../src/sinks.js';

const source = readFileSync(join(builtinSinkDir(), 'amplitude.yaml'), 'utf8');
describe('analytics sink catalogue', () => {
  it('limits workflow events to activity destinations and documents nullable connection IDs', () => {
    expect(WarehouseActivityConfig.parse({}).workflow_events).toBe(false);
    expect(WarehouseMemberConfig.safeParse({ workflow_events: true }).success).toBe(false);
    for (const name of ['postgres', 'snowflake', 's3', 'bigquery']) {
      const file = `${name}-activities.yaml`;
      const mapping = parseSinkMapping(readFileSync(join(builtinSinkDir(), file), 'utf8'), file);
      expect(mapping.sink.key_property_hint).toContain('null connection_id');
    }
  });
  it.each(['segment', 'mixpanel', 'posthog'])(
    'loads reviewed %s with samples and no piece',
    (id) => {
      const mapping = parseSinkMapping(
        readFileSync(join(builtinSinkDir(), `${id}.yaml`), 'utf8'),
        `${id}.yaml`,
      );
      expect(mapping.sink).toMatchObject({
        adapter: id,
        kind: 'analytics',
        piece: `@ocmgr/adapter-${id}`,
      });
      expect(mapping.samples.length).toBeGreaterThan(0);
      expect(mapping.sink.setup?.inputs.filter((i) => i.kind === 'secret')).toHaveLength(2);
    },
  );
  it('loads the adapter with its privacy defaults and samples', () => {
    const mapping = parseSinkMapping(source, 'amplitude.yaml');
    expect(mapping.sink).toMatchObject({ adapter: 'amplitude', kind: 'analytics' });
    expect(mapping.subject).toBe('activity');
    expect(mapping.samples.length).toBeGreaterThan(0);
    expect(AnalyticsSinkConfig.parse({})).toMatchObject({
      user_key: 'verified_email',
      missing_key: 'skip',
      lowercase_email: true,
      include_titles: false,
      groups: false,
      segment_events: false,
      workflow_events: false,
      outcome_tests: false,
    });
  });
  it.each(['crm', 'warehouse'])('does not allow an adapter on %s mappings', (kind) => {
    expect(() =>
      parseSinkMapping(source.replace('kind: analytics', `kind: ${kind}`), 'bad.yaml'),
    ).toThrow();
  });
  it('does not allow activity on a piece or an analytics mapping without erasure', () => {
    expect(() =>
      parseSinkMapping(
        source.replace('adapter: amplitude', "piece: '@activepieces/piece-amplitude'"),
        'bad.yaml',
      ),
    ).toThrow();
    expect(() =>
      parseSinkMapping(
        source.replace('    redact: {action: amplitude, transport: http, path: /delete}\n', ''),
        'bad.yaml',
      ),
    ).toThrow(/redact/);
  });
  it.each(['text', 'body', 'message_text', 'content'])('refuses message field %s', (name) => {
    expect(() =>
      parseSinkMapping(source.replace('to: ocmgr_name', `to: ${name}`), 'bad.yaml'),
    ).toThrow(/message text/);
  });
  it('requires samples and refuses an unknown key strategy', () => {
    expect(() => parseSinkMapping(source.slice(0, source.indexOf('samples:')), 'bad.yaml')).toThrow(
      /samples/,
    );
    expect(() => AnalyticsSinkConfig.parse({ user_key: 'email' })).toThrow();
  });
});
