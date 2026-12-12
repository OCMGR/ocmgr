/**
 * Who the process thinks is calling, and — mostly — who it refuses to think is
 * calling (ADR 0024).
 *
 * Every case here is one of the two failures the trusted-proxy rule exists to
 * prevent. Either a client is believed when nothing vouched for it, which turns
 * a per-client limit into a header; or a client behind a real proxy cannot be
 * named at all, which puts the whole internet in one rate-limit bucket.
 *
 * No database and no socket: `resolveClientIp` is a pure function of a header,
 * a peer and a policy, which is exactly what makes the spoofing cases cheap to
 * enumerate.
 */
import { describe, expect, it } from 'vitest';
import { ANONYMOUS_BUCKET, anonymousBucket } from '../src/rate-limit.js';
import {
  bucketAddress,
  describeTrustPolicy,
  type ForwardedRequest,
  MAX_TRUSTED_HOPS,
  normaliseIp,
  parseTrustProxy,
  resolveClientIp,
  resolveProto,
  TRUST_NOTHING,
  TrustProxyError,
} from '../src/trusted-proxy.js';

/** One request. Everything absent unless the case is about it. */
function req(over: Partial<ForwardedRequest> = {}): ForwardedRequest {
  return { forwardedFor: null, forwardedProto: null, peer: null, ...over };
}

describe('parseTrustProxy', () => {
  it('treats every spelling of "nothing" as nothing', () => {
    for (const value of [undefined, '', '  ', '0', '00', 'off', 'OFF', 'false', 'no', 'none']) {
      expect(parseTrustProxy(value), String(value)).toEqual(TRUST_NOTHING);
    }
  });

  it('reads a hop count', () => {
    expect(parseTrustProxy('1')).toEqual({ kind: 'hops', hops: 1 });
    expect(parseTrustProxy(' 2 ')).toEqual({ kind: 'hops', hops: 2 });
  });

  it('reads a list of addresses and ranges', () => {
    const policy = parseTrustProxy('127.0.0.1, 10.0.0.0/8, ::1');
    expect(policy.kind).toBe('peers');
    if (policy.kind !== 'peers') throw new Error('unreachable');
    expect(policy.entries).toEqual(['127.0.0.1', '10.0.0.0/8', '::1']);
  });

  /**
   * The two ways this is typed wrong, and both have to be loud. A hop count in
   * the hundreds walks off the end of every chain and resolves `null` for ever
   * — a limiter that has silently stopped limiting — and a misspelled range
   * matches nothing, which does the same thing.
   */
  it('refuses an implausible hop count', () => {
    expect(() => parseTrustProxy('3000')).toThrow(TrustProxyError);
    expect(() => parseTrustProxy(String(MAX_TRUSTED_HOPS + 1))).toThrow(TrustProxyError);
    expect(parseTrustProxy(String(MAX_TRUSTED_HOPS)).kind).toBe('hops');
  });

  it('refuses something that is neither', () => {
    expect(() => parseTrustProxy('yes')).toThrow(TrustProxyError);
    expect(() => parseTrustProxy('10.0.0.0/64')).toThrow(TrustProxyError);
    expect(() => parseTrustProxy('127.0.0.1, banana')).toThrow(/banana/);
  });

  it('says what it decided, without naming what it trusts as a hop count', () => {
    expect(describeTrustPolicy(TRUST_NOTHING)).toMatch(/no proxy trusted/);
    expect(describeTrustPolicy(parseTrustProxy('1'))).toMatch(/1 proxy hop/);
    expect(describeTrustPolicy(parseTrustProxy('10.0.0.0/8'))).toMatch(/10\.0\.0\.0\/8/);
  });
});

describe('with nothing trusted', () => {
  const policy = TRUST_NOTHING;

  it('is the peer, and never the header', () => {
    const ip = resolveClientIp(req({ peer: '198.51.100.4', forwardedFor: '203.0.113.9' }), policy);
    expect(ip).toBe('198.51.100.4');
  });

  /**
   * The whole point, stated once. A caller that writes its own
   * `X-Forwarded-For` is a caller trying to pick its own rate-limit bucket, and
   * with nothing in front of this process there is nobody who could have
   * appended anything truthful to it.
   */
  it('ignores a forwarded header from an untrusted peer entirely', () => {
    expect(resolveClientIp(req({ forwardedFor: '203.0.113.9' }), policy)).toBeNull();
    expect(
      resolveClientIp(req({ peer: '198.51.100.4', forwardedFor: '1.1.1.1, 2.2.2.2' }), policy),
    ).toBe('198.51.100.4');
  });

  it('reads no scheme from a header either', () => {
    expect(resolveProto(req({ forwardedProto: 'https' }), policy)).toBeNull();
  });
});

describe('with a hop count', () => {
  const one = parseTrustProxy('1');
  const two = parseTrustProxy('2');

  /**
   * A proxy such as Caddy holds the socket and appends the client address
   * it sees.
   */
  it('takes the address the single trusted proxy appended', () => {
    const ip = resolveClientIp(req({ peer: '10.0.0.7', forwardedFor: '203.0.113.9' }), one);
    expect(ip).toBe('203.0.113.9');
  });

  /**
   * A caller prepending fictitious hops moves its *own* address rightward and
   * everything it invented leftward, which is the position the count never
   * selects. This is the spoofing case for the hop form.
   */
  it('strips exactly one hop, whatever the caller prepended', () => {
    const ip = resolveClientIp(
      req({ peer: '10.0.0.7', forwardedFor: '9.9.9.9, 8.8.8.8, 203.0.113.9' }),
      one,
    );
    expect(ip).toBe('203.0.113.9');
  });

  it('strips exactly two when two are trusted', () => {
    const ip = resolveClientIp(
      req({ peer: '10.0.0.7', forwardedFor: '9.9.9.9, 203.0.113.9, 10.0.0.8' }),
      two,
    );
    expect(ip).toBe('203.0.113.9');
  });

  /**
   * The chain is shorter than the operator promised, so the proxy in front is
   * not the one they described — someone is reaching the process directly, or
   * the count is wrong. Either way there is no honest answer, and inventing one
   * would credit the request to whoever wrote the header.
   */
  it('answers null when the chain is shorter than the count', () => {
    expect(resolveClientIp(req({ peer: '10.0.0.7' }), one)).toBeNull();
    expect(resolveClientIp(req({ peer: '10.0.0.7', forwardedFor: '203.0.113.9' }), two)).toBeNull();
  });

  /**
   * The scheme is read at the position the *address* came from, not at the
   * left-most entry — which is the same argument, applied to the same pair of
   * headers. `X-Forwarded-For` and `X-Forwarded-Proto` grow in step, so the
   * entry a trusted proxy wrote is the same distance from the right in both.
   */
  it('reads the scheme at the position the chain decides', () => {
    const forwardedFor = '203.0.113.9';
    const peer = '10.0.0.7';
    expect(resolveProto(req({ peer, forwardedFor, forwardedProto: 'https' }), one)).toBe('https');
    expect(resolveProto(req({ peer, forwardedFor, forwardedProto: 'gopher' }), one)).toBeNull();
  });

  /**
   * The spoofing case for the scheme: a caller sends
   * `X-Forwarded-Proto: https` over plain HTTP. A proxy that appends rather than
   * overwrites leaves that untrusted value at the front. The proxy's own
   * entry is the last one.
   */
  it('is not fooled by a scheme the caller prepended', () => {
    const arrived = req({
      peer: '10.0.0.7',
      forwardedFor: '198.51.100.4, 203.0.113.9',
      forwardedProto: 'https, http',
    });
    expect(resolveProto(arrived, one)).toBe('http');
    // Two hops trusted: the entry one further left is the outer proxy's, and it
    // is the one that saw the client.
    expect(resolveProto(arrived, two)).toBe('https');
  });

  /**
   * No client, no scheme. The chain did not match the policy, so nothing in
   * either header is known to have been written by a proxy.
   */
  it('says nothing about the scheme when it cannot name the client', () => {
    expect(resolveProto(req({ peer: '10.0.0.7', forwardedProto: 'https' }), one)).toBeNull();
  });

  /**
   * The headers do not always grow in step. Fly appends two `X-Forwarded-For`
   * entries and one `X-Forwarded-Proto`, so a positional read alone would ask
   * for `entries[-1]` and log no scheme. A header shorter than the offset whose
   * entries all agree is the proxies agreeing, and the right-most entry is
   * theirs.
   */
  it('falls back to a unanimous scheme header shorter than the chain', () => {
    const arrived = req({
      peer: '10.0.0.7',
      forwardedFor: '198.51.100.4, 203.0.113.9',
      forwardedProto: 'https',
    });
    expect(resolveProto(arrived, two)).toBe('https');
    // Two proxies that agree, read at a position neither of them filled.
    expect(
      resolveProto(
        req({
          peer: '10.0.0.7',
          forwardedFor: '198.51.100.4, 203.0.113.9, 192.0.2.5',
          forwardedProto: 'https, https',
        }),
        parseTrustProxy('3'),
      ),
    ).toBe('https');
    expect(resolveProto({ ...arrived, forwardedProto: null }, two)).toBeNull();
  });

  /**
   * Entries that disagree are entries one of which a caller wrote, and the
   * fallback must not choose between them.
   */
  it('says nothing when a short scheme header disagrees with itself', () => {
    const arrived = req({
      peer: '10.0.0.7',
      forwardedFor: '198.51.100.4, 203.0.113.9, 192.0.2.5',
      forwardedProto: 'https, http',
    });
    expect(resolveProto(arrived, parseTrustProxy('3'))).toBeNull();
  });
});

/**
 * RFC 7239's `Forwarded:` is the standardised spelling and nothing this project
 * deploys behind writes it. Reading it would add a second path to the same
 * answer — and, worse, one a caller could write on a deployment whose proxy
 * only sets `X-Forwarded-For`.
 */
describe('the Forwarded header', () => {
  it('is not read, whatever is trusted', () => {
    const arrived = {
      ...req({ peer: '10.0.0.7' }),
      // Not part of `ForwardedRequest` at all; this asserts the shape as much
      // as the behaviour.
    } as ForwardedRequest & { forwarded?: string };
    arrived.forwarded = 'for=203.0.113.9;proto=https';
    expect(resolveClientIp(arrived, parseTrustProxy('1'))).toBeNull();
    expect(resolveProto(arrived, parseTrustProxy('1'))).toBeNull();
    expect(Object.keys(req())).toEqual(['forwardedFor', 'forwardedProto', 'peer']);
  });
});

describe('with a list of proxies', () => {
  const policy = parseTrustProxy('10.0.0.0/8, 127.0.0.1');

  it('walks right to left and stops at the first address it does not vouch for', () => {
    const ip = resolveClientIp(
      req({ peer: '10.0.0.7', forwardedFor: '203.0.113.9, 10.0.0.9' }),
      policy,
    );
    expect(ip).toBe('203.0.113.9');
  });

  /**
   * A caller writing addresses that *look* like the trusted range does not get
   * to walk the resolver past its own: the walk starts at the socket, and the
   * socket is the one address it cannot choose.
   */
  it('is not escaped by a caller writing trusted-looking hops', () => {
    const ip = resolveClientIp(
      req({ peer: '10.0.0.7', forwardedFor: '10.0.0.1, 10.0.0.2, 203.0.113.9' }),
      policy,
    );
    expect(ip).toBe('203.0.113.9');
  });

  it('ignores the chain when the peer is not a trusted proxy', () => {
    const ip = resolveClientIp(req({ peer: '198.51.100.4', forwardedFor: '203.0.113.9' }), policy);
    expect(ip).toBe('198.51.100.4');
  });

  it('stops at an entry that is not an address at all', () => {
    expect(
      resolveClientIp(req({ peer: '10.0.0.7', forwardedFor: 'unknown, 10.0.0.9' }), policy),
    ).toBeNull();
  });

  it('answers null when every hop was a proxy and none named a client', () => {
    expect(resolveClientIp(req({ peer: '10.0.0.7', forwardedFor: '10.0.0.9' }), policy)).toBeNull();
  });
});

describe('addresses', () => {
  it('canonicalises IPv6, so one client is one bucket', () => {
    expect(normaliseIp('2001:DB8:0:0:0:0:0:1')).toBe('2001:db8::1');
    expect(normaliseIp('2001:db8::1')).toBe('2001:db8::1');
    expect(normaliseIp('::1')).toBe('::1');
  });

  /**
   * Node hands us `::ffff:203.0.113.7` on a dual-stack socket and the proxy
   * writes `203.0.113.7`. They are one client and must be one bucket.
   */
  it('unmaps IPv4-in-IPv6', () => {
    expect(normaliseIp('::ffff:203.0.113.7')).toBe('203.0.113.7');
  });

  it('drops a zone id', () => {
    expect(normaliseIp('fe80::1%eth0')).toBe('fe80::1');
  });

  it('refuses an octet with a leading zero, which two parsers read two ways', () => {
    expect(normaliseIp('010.0.0.1')).toBeNull();
    expect(normaliseIp('256.0.0.1')).toBeNull();
    expect(normaliseIp('not an address')).toBeNull();
  });

  it('resolves an IPv6 client through an IPv6 proxy', () => {
    const policy = parseTrustProxy('2001:db8::/32');
    const ip = resolveClientIp(
      req({ peer: '2001:db8::5', forwardedFor: '2001:DB8:ABCD::9, 2001:db8::6' }),
      policy,
    );
    // Inside 2001:db8::/32, so it keeps walking — every hop was a proxy.
    expect(ip).toBeNull();
    expect(
      resolveClientIp(
        req({ peer: '2001:db8::5', forwardedFor: '2001:db9::9, 2001:db8::6' }),
        policy,
      ),
    ).toBe('2001:db9::9');
  });

  /**
   * The development case: `serve` on a laptop with nothing in front. The peer
   * is loopback, it is the client, and a bucket keyed on it is correct.
   */
  it('names the loopback caller in development', () => {
    expect(resolveClientIp(req({ peer: '127.0.0.1' }), TRUST_NOTHING)).toBe('127.0.0.1');
    expect(resolveClientIp(req({ peer: '::1' }), TRUST_NOTHING)).toBe('::1');
  });
});

describe('the unauthenticated bucket', () => {
  it('is per client when there is one, and shared when there is not', () => {
    expect(anonymousBucket(null)).toBe(ANONYMOUS_BUCKET);
    expect(anonymousBucket('203.0.113.9')).toBe('anon:203.0.113.9');
  });

  /**
   * The IPv6 case, which a per-address bucket gets wrong in the direction that
   * matters: the smallest block anybody is allocated is a /64, so an attacker
   * on one prefix would otherwise have a fresh budget per request for ever, and
   * a fresh map entry with it.
   */
  it('is the /64 on IPv6, because that is the smallest thing anybody is given', () => {
    expect(bucketAddress('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2::/64');
    expect(anonymousBucket('2001:db8:1:2::dead')).toBe('anon:2001:db8:1:2::/64');
    // One prefix is one bucket however many addresses in it are used…
    expect(anonymousBucket('2001:db8:1:2::1')).toBe(anonymousBucket('2001:db8:1:2::2'));
    // …and the next prefix along is a different one.
    expect(anonymousBucket('2001:db8:1:3::1')).not.toBe(anonymousBucket('2001:db8:1:2::1'));
  });

  it('leaves IPv4 whole, where an address is already one client', () => {
    expect(bucketAddress('203.0.113.9')).toBe('203.0.113.9');
    // Including the dual-stack spelling, which is the same client.
    expect(bucketAddress('::ffff:203.0.113.9')).toBe('203.0.113.9');
  });

  /**
   * The map is shared with the `user:` buckets and with raw key ids, so an
   * address must not be able to name one of those. A uuid contains no colon and
   * no dot, and the prefix settles it regardless.
   */
  it('cannot collide with a key or a person', () => {
    expect(anonymousBucket('203.0.113.9')).not.toBe('203.0.113.9');
    expect(anonymousBucket('203.0.113.9').startsWith('anon:')).toBe(true);
  });
});
