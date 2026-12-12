import { configureEgress } from '@ocmgr/engine';
import { OutpostConfigError } from '@ocmgr/events';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveEgressConfig } from '../src/doctor/env.js';
import { eventsClientFromEnv } from '../src/events.js';

/**
 * The process's long-lived readers of the delivery client — `/healthz?deep=1`,
 * `get_ops_status`, the usage rollup, the destinations screen — all go through
 * `eventsClientFromEnv`. Under the private-egress refusal they must see "no
 * delivery service" when OUTPOST_URL is configured but not admitted. A refusal
 * thrown here would turn every reader into an error and fail the usage rollup
 * for every workspace.
 */
describe('eventsClientFromEnv under the private-egress refusal', () => {
  const configured = { OUTPOST_URL: 'http://outpost.internal:3333', OUTPOST_API_KEY: 'k' };
  afterEach(() => configureEgress('allow'));

  it('is no delivery service on a hosted instance with OUTPOST_URL still set', () => {
    expect(eventsClientFromEnv({ ...configured, OCMGR_HOSTED: '1' })).toBeNull();
    expect(eventsClientFromEnv({ ...configured, OCMGR_BILLING: 'polar' })).toBeNull();
  });

  it('is no delivery service under explicit deny or a deny process policy', () => {
    expect(eventsClientFromEnv({ ...configured, OCMGR_EGRESS_PRIVATE: 'deny' })).toBeNull();
    configureEgress('deny');
    expect(eventsClientFromEnv({ ...configured, OCMGR_EGRESS_PRIVATE: 'allow' })).toBeNull();
  });

  it('is a delivery service under deny when OUTPOST_URL is the origin admitted at startup', () => {
    const env: NodeJS.ProcessEnv = { ...configured, OCMGR_HOSTED: '1' };
    const egress = resolveEgressConfig(env);
    expect(egress).toEqual({
      policy: 'deny',
      admit: { events: 'http://outpost.internal:3333' },
      hosts: {},
    });
    configureEgress(egress.policy, egress);
    expect(eventsClientFromEnv(env)).not.toBeNull();
  });

  it('stays no delivery service when the admitted origin is a different one', () => {
    configureEgress('deny', { admit: { events: 'http://outpost.internal:3334' } });
    expect(eventsClientFromEnv({ ...configured, OCMGR_HOSTED: '1' })).toBeNull();
  });

  it('does not hold an operator to the refusal once delivery is allowed', () => {
    const env: NodeJS.ProcessEnv = { ...configured, OCMGR_HOSTED: '1' };
    expect(eventsClientFromEnv(env)).toBeNull();
    env.OCMGR_EGRESS_PRIVATE = 'allow';
    expect(eventsClientFromEnv(env)).not.toBeNull();
  });

  it('still refuses the half-configured shape loudly', () => {
    expect(() => eventsClientFromEnv({ OUTPOST_URL: 'http://outpost:3333' })).toThrow(
      OutpostConfigError,
    );
  });

  it('is null with no Outpost at all', () => {
    expect(eventsClientFromEnv({})).toBeNull();
  });
});
