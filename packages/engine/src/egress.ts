import { assertPublicDestination, type EgressPolicy, egressPolicy } from '@ocmgr/egress';
import { RequestRefusedError } from './errors.js';

// The policy itself lives in `@ocmgr/egress`, a leaf the pieces runner shares.
export {
  admittedOrigin,
  appBrokerConfigured,
  assertPublicDestination,
  cellAppProblem,
  configureEgress,
  type EgressOptions,
  type EgressPolicy,
  type EgressSite,
  egressFetch,
  egressHosts,
  egressOrigin,
  egressPolicy,
  parseEgressHosts,
} from '@ocmgr/egress';
/** URL inputs only; profile URLs and relative endpoint templates are not fetched. */
export async function assertConnectionEgress(
  config: Record<string, unknown>,
  policy: EgressPolicy = egressPolicy(),
): Promise<void> {
  if (policy === 'allow') return;
  for (const key of ['url', 'baseUrl', 'endpoint']) {
    if (typeof config[key] !== 'string') continue;
    try {
      await assertPublicDestination(config[key], policy);
    } catch {
      throw new RequestRefusedError(
        'USAGE',
        `Check the source address in ${key}. Enter the provider’s public web address. If it is already correct, ask the provider or your administrator to check that it is reachable from the internet.`,
        `Supply the provider's public URL in config.${key} with create_connection or update_connection.`,
      );
    }
  }
}
