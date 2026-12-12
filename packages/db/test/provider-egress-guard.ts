/**
 * Tests never reach the instance judgment provider.
 *
 * Judgment and tone use a provider built from the process environment:
 * a `TYPESAFE_API_KEY` exported in a developer's shell would turn every `match`,
 * ingest and tone path in the suite into real, billed calls carrying synthetic
 * community data. Importing
 * the database harness therefore does two things before any test runs:
 *
 * 1. It removes the instance judgment variables the run inherited. A test that
 *    needs a key stubs one (`vi.stubEnv`) after this, with an HTTP stub.
 * 2. It refuses any socket to the provider's hosts, so a test that stubs a key
 *    and forgets the fetch seam fails here, locally, rather than contacting the
 *    vendor with a dummy key and synthetic text.
 */
import net from 'node:net';
import tls from 'node:tls';

export const INSTANCE_JUDGMENT_ENV = [
  'TYPESAFE_API_KEY',
  'TYPESAFE_JUDGMENT_MODEL',
  'OCMGR_JUDGMENT_CAP_CALLS',
] as const;

/** Marks the patched functions, so a test can tell the guard is installed without dialling out. */
export const PROVIDER_EGRESS_GUARD = Symbol.for('ocmgr.test.providerEgressGuard');

const PROVIDER_HOST = /(^|\.)typesafe\.ai\.?$/i;

export class ProviderEgressRefused extends Error {
  constructor() {
    super('Tests must not contact the judgment provider; inject a fetch stub.');
    this.name = 'ProviderEgressRefused';
  }
}

function hostOf(args: unknown[]): string | undefined {
  for (const arg of args) {
    if (typeof arg === 'string' && !/^\d+$/.test(arg)) return arg;
    if (arg && typeof arg === 'object') {
      const o = arg as { servername?: unknown; host?: unknown; hostname?: unknown };
      for (const v of [o.servername, o.host, o.hostname]) if (typeof v === 'string') return v;
    }
  }
  return undefined;
}

function guarded<F extends (...args: never[]) => unknown>(original: F): F {
  if ((original as unknown as Record<symbol, unknown>)[PROVIDER_EGRESS_GUARD]) return original;
  const wrapper = function (this: unknown, ...args: unknown[]) {
    const host = hostOf(args);
    if (host !== undefined && PROVIDER_HOST.test(host)) throw new ProviderEgressRefused();
    return (original as unknown as (...a: unknown[]) => unknown).apply(this, args);
  } as unknown as F;
  for (const symbol of Object.getOwnPropertySymbols(original))
    Object.defineProperty(wrapper, symbol, Object.getOwnPropertyDescriptor(original, symbol) ?? {});
  Object.defineProperty(wrapper, PROVIDER_EGRESS_GUARD, { value: true });
  return wrapper;
}

export function installProviderEgressGuard(env: NodeJS.ProcessEnv = process.env): void {
  for (const key of INSTANCE_JUDGMENT_ENV) delete env[key];
  tls.connect = guarded(tls.connect);
  net.connect = guarded(net.connect);
  net.createConnection = guarded(net.createConnection);
}

installProviderEgressGuard();
