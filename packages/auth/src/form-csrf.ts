/**
 * A synchroniser token for the one form in ocmgr that a browser posts
 * without any JavaScript: the consent page.
 *
 * ## Why a token exists here and nowhere else
 *
 * Everything else that a session cookie can change is reached by `fetch` from
 * the app's own JavaScript, and a `fetch` always carries an `Origin`. So
 * `crossSiteWrite` — origin, else Fetch Metadata — answers the question for
 * every one of them, and a token would be ceremony.
 *
 * A *document*-initiated form POST is the case that is not covered, because two
 * of the three headers are optional in practice:
 *
 * - `Origin` is serialised as the opaque `null` when the posting document's
 *   referrer policy is `no-referrer` (Fetch, "append a request `Origin`
 *   header"). The consent page uses this policy, so an origin-only check
 *   would refuse its form submission.
 * - `Sec-Fetch-Site` is Fetch Metadata, which is not universal — a browser that
 *   sends neither header leaves the check with nothing to read, and the only
 *   safe answer is to refuse.
 *
 * The token is the third proof, and the one that does not depend on a header a
 * browser might not send: an unguessable value that is only ever written into a
 * page served over this origin to this session. A cross-site page can cause a
 * POST, but it cannot read one of ours to find out what to put in it.
 *
 * ## What it binds to
 *
 * The session **and** the payload. Binding to the session alone would let a
 * token minted for one authorization request be replayed against another —
 * which for this form means approving a *different* client, with different
 * scopes, for a person who only ever saw the first page. So the signed message
 * is the session id and the exact `oauth_query` the form carries, and a token
 * proves "this browser was shown this decision".
 *
 * It is not a secret worth storing: it is derived, so nothing has to be
 * remembered between the GET that renders it and the POST that checks it, and
 * an instance running two replicas needs no shared state for it to work.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

/** Mint and check the hidden field. Bound to one instance's auth secret. */
export interface FormCsrf {
  /** The value for the hidden input, for this session and this payload. */
  issue(input: { sessionId: string; payload: string }): string;
  /** Whether `token` is the one {@link issue} would have produced. */
  verify(input: { sessionId: string; payload: string; token: string }): boolean;
}

/**
 * The domain separator. Without it the secret would sign two different kinds of
 * message with the same key, and a value minted for one could be presented as
 * the other.
 */
const PURPOSE = 'ocmgr/form-csrf/v1';

/**
 * Lengths are compared before the bytes, because `timingSafeEqual` throws on a
 * mismatch rather than returning false — and a token is a string a caller
 * chose, so the wrong length is the ordinary case rather than the strange one.
 */
function sameToken(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function createFormCsrf(secret: string): FormCsrf {
  const sign = ({ sessionId, payload }: { sessionId: string; payload: string }): string =>
    createHmac('sha256', secret)
      // Lengths rather than a separator character: a delimiter that can appear
      // in either field is a delimiter two different pairs can collide on.
      .update(`${PURPOSE}\n${sessionId.length}:${sessionId}\n${payload.length}:${payload}`)
      .digest('base64url');
  return {
    issue: sign,
    verify: ({ sessionId, payload, token }) =>
      token !== '' && sameToken(sign({ sessionId, payload }), token),
  };
}
