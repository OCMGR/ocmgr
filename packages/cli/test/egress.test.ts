import { expect, it } from 'vitest';
import { resolveEgressConfig, resolveEgressPolicy } from '../src/doctor/env.js';
import { warnEgressHosts } from '../src/runtime-env.js';

it('defaults every runtime to deny and preserves explicit operator overrides', () => {
  expect(resolveEgressPolicy({})).toBe('deny');
  expect(resolveEgressPolicy({ OCMGR_EGRESS_PRIVATE: '' })).toBe('deny');
  expect(resolveEgressPolicy({ OCMGR_HOSTED: '1' })).toBe('deny');
  expect(resolveEgressPolicy({ OCMGR_HOSTED: '1', OCMGR_EGRESS_PRIVATE: 'allow' })).toBe('allow');
  expect(resolveEgressPolicy({ OCMGR_EGRESS_PRIVATE: 'allow' })).toBe('allow');
  expect(resolveEgressPolicy({ OCMGR_EGRESS_PRIVATE: 'deny' })).toBe('deny');
  expect(() => resolveEgressPolicy({ OCMGR_EGRESS_PRIVATE: 'oops' })).toThrow();
});

it('admits exactly the OUTPOST_URL origin for the events client, and nothing without one', () => {
  expect(resolveEgressConfig({ OCMGR_HOSTED: '1' })).toEqual({
    policy: 'deny',
    admit: {},
    hosts: {},
  });
  expect(
    resolveEgressConfig({
      OCMGR_HOSTED: '1',
      OUTPOST_URL: 'http://ocmgr-fly-test-outpost.internal:3333',
    }),
  ).toEqual({
    policy: 'deny',
    admit: { events: 'http://ocmgr-fly-test-outpost.internal:3333' },
    hosts: {},
  });
  // The origin only: a path, a trailing slash and a default port all normalise away.
  expect(resolveEgressConfig({ OUTPOST_URL: 'https://delivery.example:443/2025-07-01/' })).toEqual({
    policy: 'deny',
    admit: { events: 'https://delivery.example' },
    hosts: {},
  });
  // Render's `hostport` has no scheme; it admits nothing rather than guessing one.
  for (const url of ['ocmgr-outpost:10000', 'amqp://rabbitmq:5672', 'not a url', ''])
    expect(resolveEgressConfig({ OCMGR_EGRESS_PRIVATE: 'deny', OUTPOST_URL: url }).admit).toEqual(
      {},
    );
});

it('reads the operator host map, and refuses one on the hosted production instance', () => {
  const OCMGR_EGRESS_HOSTS = 'slack.com=fdaa:0:1::2,api.typeform.com=203.0.113.9|fdaa::3';
  expect(resolveEgressConfig({ OCMGR_HOSTED: '1', OCMGR_EGRESS_HOSTS }).hosts).toEqual({
    'slack.com': ['fdaa:0:1::2'],
    'api.typeform.com': ['203.0.113.9', 'fdaa::3'],
  });
  expect(() => resolveEgressConfig({ OCMGR_BILLING: 'polar', OCMGR_EGRESS_HOSTS })).toThrow(
    'refused with OCMGR_BILLING=polar',
  );
  // Blank is no map, which billing does not mind.
  expect(resolveEgressConfig({ OCMGR_BILLING: 'polar', OCMGR_EGRESS_HOSTS: '' }).hosts).toEqual({});
  expect(() => resolveEgressConfig({ OCMGR_EGRESS_HOSTS: 'slack.com=mock.internal' })).toThrow(
    'OCMGR_EGRESS_HOSTS entry "slack.com=mock.internal"',
  );
});

it('limits host maps in the production image to Fly load-test cells with billing off', () => {
  const env = { NODE_ENV: 'production', OCMGR_EGRESS_HOSTS: 'slack.com=127.0.0.1' };
  for (const name of [undefined, 'ocmgr-app', 'ocmgr-loadtesting']) {
    expect(() => resolveEgressConfig({ ...env, FLY_APP_NAME: name })).toThrow(
      'refused in production',
    );
  }
  for (const name of ['ocmgr-loadtest', 'ocmgr-loadtest-a-worker', 'ocmgr-loadtest-a-pieces']) {
    const cell = { ...env, FLY_APP_NAME: name };
    expect(resolveEgressConfig(cell).hosts).toEqual({ 'slack.com': ['127.0.0.1'] });
    expect(() => resolveEgressConfig({ ...cell, OCMGR_BILLING: 'polar' })).toThrow(
      'refused with OCMGR_BILLING=polar',
    );
  }
  expect(resolveEgressConfig({ NODE_ENV: 'production' }).hosts).toEqual({});
});

it('warns once on stderr naming only the mapped hosts', () => {
  const lines: string[] = [];
  warnEgressHosts({}, (line) => lines.push(line));
  expect(lines).toEqual([]);
  warnEgressHosts({ 'slack.com': ['203.0.113.9'], 'zoom.us': ['fdaa::3'] }, (line) =>
    lines.push(line),
  );
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain('slack.com, zoom.us');
  expect(lines[0]).not.toContain('203.0.113.9');
});
