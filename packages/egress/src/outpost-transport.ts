import { lookup } from 'node:dns';
import { activeTraceId, metricsEnabled, withSpan } from '@ocmgr/telemetry';
import { Agent, buildConnector, Dispatcher1Wrapper } from 'undici';

/** Real DNS and TCP/TLS work for the configured Outpost service only. No global
 * hooks, headers or address attributes; pooled requests have no connect span. */
const transports = new WeakMap<typeof fetch, typeof fetch>();
export function outpostTransport(nativeFetch: typeof fetch): typeof fetch {
  const existing = transports.get(nativeFetch);
  if (existing) return existing;
  const connector = buildConnector({
    lookup(hostname, options, callback) {
      if (!metricsEnabled() || !activeTraceId()) return lookup(hostname, options, callback);
      let deliver: (() => void) | undefined;
      void withSpan(
        'outpost.dns',
        'CLIENT',
        { 'outpost.phase': 'dns' },
        () =>
          new Promise<void>((resolve, reject) => {
            lookup(hostname, options, (error, address, family) => {
              deliver = () => callback(error, address, family);
              if (error) reject(error);
              else resolve();
            });
          }),
      ).then(
        () => deliver?.(),
        (error: Error) => {
          if (deliver) deliver();
          else callback(error, '', 0);
        },
      );
    },
  });
  const agent = new Agent({
    connect(options, callback) {
      if (!metricsEnabled() || !activeTraceId()) return connector(options, callback);
      // End the child before releasing the request callback, including failure;
      // otherwise an immediately failed root can flush before its child ends.
      let deliver: (() => void) | undefined;
      void withSpan(
        'outpost.connect',
        'CLIENT',
        { 'outpost.phase': 'connect' },
        () =>
          new Promise<void>((resolve, reject) => {
            connector(options, (error, socket) => {
              if (error || !socket) {
                const failure = error ?? new Error('Connector returned no socket');
                deliver = () => callback(failure, null);
                reject(failure);
              } else {
                deliver = () => callback(null, socket);
                resolve();
              }
            });
          }),
      ).then(
        () => deliver?.(),
        (error: Error) => {
          if (deliver) deliver();
          else callback(error, null);
        },
      );
    },
  });
  const dispatcher = new Dispatcher1Wrapper(agent);
  // Keep any policy-owned pinned dispatcher: never widen the egress boundary.
  const transport: typeof fetch = (input, init) =>
    nativeFetch(input, { dispatcher, ...init } as RequestInit);
  transports.set(nativeFetch, transport);
  return transport;
}
