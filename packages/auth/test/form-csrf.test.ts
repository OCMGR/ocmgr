/**
 * The consent form's hidden field (`src/form-csrf.ts`).
 *
 * It is a third proof of same-site, so the properties that matter are the ones
 * that make it a proof at all: it is a function of the secret, of the session
 * and of the exact decision the page was rendered for, and nothing else.
 */
import { describe, expect, it } from 'vitest';
import { createFormCsrf } from '../src/form-csrf.js';

const SECRET = 'a-secret-nobody-else-has-0123456789abcdef';

describe('the consent form token', () => {
  const csrf = createFormCsrf(SECRET);
  const input = { sessionId: 'sess-1', payload: 'client_id=a&scope=read' };

  it('verifies the value it issued', () => {
    const token = csrf.issue(input);
    expect(token).not.toBe('');
    expect(csrf.verify({ ...input, token })).toBe(true);
  });

  it('will not verify against another session', () => {
    // Otherwise a token read out of one person's page would work in another's.
    const token = csrf.issue(input);
    expect(csrf.verify({ ...input, sessionId: 'sess-2', token })).toBe(false);
  });

  it('will not verify against another authorization request', () => {
    /*
     * The replay that binding to the session alone would allow: a token minted
     * for one client's page, posted with a query naming a different client and
     * wider scopes, by somebody who only ever read the first page.
     */
    const token = csrf.issue(input);
    expect(csrf.verify({ ...input, payload: 'client_id=b&scope=read+admin', token })).toBe(false);
  });

  it('will not verify a token minted under a different secret', () => {
    const token = createFormCsrf('a-different-secret-entirely-9876543210').issue(input);
    expect(csrf.verify({ ...input, token })).toBe(false);
  });

  it('refuses an empty token, and one of the wrong length', () => {
    // `timingSafeEqual` throws on a length mismatch, so the wrong length has to
    // be answered before the bytes are compared rather than by them.
    expect(csrf.verify({ ...input, token: '' })).toBe(false);
    expect(csrf.verify({ ...input, token: 'short' })).toBe(false);
    expect(csrf.verify({ ...input, token: `${csrf.issue(input)}x` })).toBe(false);
  });

  it('does not let two different pairs collide on a delimiter', () => {
    /*
     * `a` + `bc` and `ab` + `c` are the same bytes with a naive separator, and
     * the payload is a query string a client has a say in — so a length-prefixed
     * encoding is the difference between a signature over a pair and a
     * signature over a concatenation.
     */
    const left = csrf.issue({ sessionId: 'a', payload: 'bc' });
    const right = csrf.issue({ sessionId: 'ab', payload: 'c' });
    expect(left).not.toBe(right);
  });
});
