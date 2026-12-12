/** CIMD's deadline covers DNS as well as the pinned HTTPS request. */
import { request } from 'node:https';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { isPublicRoutableHost } from '@better-auth/core/utils/host';
import type { ClientMetadataResourceFetch } from '@better-auth/oauth-provider';
import { createLookup, isPublicIp } from '@ocmgr/egress';

const lookup = createLookup();

/**
 * Keep CIMD's public-only policy independent of operator egress allowances.
 * c-ares cancellation releases DNS work when the plugin's deadline expires;
 * getaddrinfo cannot be cancelled and holds the shared libuv thread pool.
 * The plugin enforces document size and metadata policy. This transport owns
 * an absolute deadline through socket closure, even if the plugin discards
 * the response at headers and clears its own timeout.
 */
export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (input, init) => {
  const webRequest = new Request(input, init);
  const url = new URL(webRequest.url);
  if (url.protocol !== 'https:') throw new TypeError('CIMD requires HTTPS');
  if (webRequest.method !== 'GET' && webRequest.method !== 'HEAD') {
    throw new TypeError('CIMD supports only GET and HEAD');
  }
  webRequest.signal.throwIfAborted();
  const controller = new AbortController();
  const signal = controller.signal;
  const abort = () => controller.abort(webRequest.signal.reason);
  webRequest.signal.addEventListener('abort', abort, { once: true });
  const deadline = setTimeout(
    () => controller.abort(new DOMException('CIMD fetch timed out', 'TimeoutError')),
    5000,
  );
  deadline.unref();
  const cleanup = () => {
    clearTimeout(deadline);
    webRequest.signal.removeEventListener('abort', abort);
  };
  try {
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const addresses = isIP(hostname) ? [hostname] : await lookup(hostname, signal);
    signal.throwIfAborted();
    // Both classifiers must agree: egress also refuses SIIT-translated and
    // ORCHID ranges that the provider's own check treats as public.
    if (
      addresses.length === 0 ||
      addresses.some((address) => !isPublicRoutableHost(address) || !isPublicIp(address))
    ) {
      throw new TypeError('Metadata hostname must resolve only to public-routable addresses');
    }
    const pinned = addresses.map((address) => ({ address, family: isIP(address) }));
    const [first] = pinned as [(typeof pinned)[number]];
    const headers = Object.fromEntries(webRequest.headers.entries());
    headers.host = url.host;
    return await new Promise<Response>((resolve, reject) => {
      const req = request(
        url,
        {
          agent: false,
          method: webRequest.method,
          headers,
          servername: isIP(hostname) ? undefined : hostname,
          signal,
          // No second DNS lookup, redirects, or change of TLS identity.
          // Every checked address, so a family that cannot connect can fall back.
          lookup: (_host, options, callback) => {
            if (options.all) callback(null, pinned);
            else callback(null, first.address, first.family);
          },
        },
        (response) => {
          try {
            const status = response.statusCode ?? 500;
            const responseHeaders = new Headers();
            for (const [name, value] of Object.entries(response.headers)) {
              if (Array.isArray(value))
                for (const item of value) responseHeaders.append(name, item);
              else if (value !== undefined) responseHeaders.append(name, value);
            }
            const body =
              webRequest.method === 'HEAD' || status !== 200
                ? null
                : (Readable.toWeb(response) as ReadableStream<Uint8Array>);
            // Neither CIMD documents nor JWKS consume non-200 bodies. Preserve
            // status/cache headers for the plugin, but release their socket now.
            if (body === null) response.destroy();
            resolve(
              new Response(body, {
                status,
                statusText: response.statusMessage ?? '',
                headers: responseHeaders,
              }),
            );
          } catch (error) {
            // HTTP's response event runs after the Promise executor. A status
            // Node accepts (for example 600) can be invalid for Fetch Response;
            // reject the fetch instead of throwing out of the event callback.
            response.destroy();
            reject(error);
          }
        },
      );
      // A resolved Response does not mean its socket or body has finished.
      req.once('close', cleanup);
      req.on('error', reject);
      req.end();
    });
  } catch (error) {
    cleanup();
    throw error;
  }
};
