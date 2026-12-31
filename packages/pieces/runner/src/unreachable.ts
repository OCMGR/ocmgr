import { EgressDestinationError } from '@ocmgr/egress';

/** What Node, undici and the DNS client call a vendor that did not answer. */
const UNREACHABLE =
  /^(?:ECONN(?:REFUSED|RESET|ABORTED)|EAI_AGAIN|ENOTFOUND|EPIPE|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|UND_ERR_(?:CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET))$/;
/** A vendor library can wrap the error of the connection more than once. */
export function unreachable(error: unknown): boolean {
  for (let e = error, depth = 0; typeof e === 'object' && e !== null && depth < 6; depth++) {
    if (e instanceof EgressDestinationError) return e.lookupFailed;
    const { code, cause } = e as { code?: unknown; cause?: unknown };
    if (UNREACHABLE.test(String(code))) return true;
    e = cause;
  }
  return false;
}
