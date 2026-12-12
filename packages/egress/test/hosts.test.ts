/**
 * The operator's host map (`OCMGR_EGRESS_HOSTS`): a load-test cell connects
 * named vendor hosts to its mock while the URL, the Host header and (over TLS)
 * the server name stay production's. Unmapped hosts keep today's behaviour,
 * including deny refusing a private one.
 */
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { fetch as undiciFetch } from 'undici';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  configureEgress,
  egressFetch,
  egressHosts,
  formatEgressHosts,
  parseEgressHosts,
} from '../src/index.js';

describe('parseEgressHosts', () => {
  it('reads hosts, IPv4 and IPv6 addresses, and treats unset or blank as no map', () => {
    expect(parseEgressHosts(undefined)).toEqual({});
    expect(parseEgressHosts('  ')).toEqual({});
    expect(
      parseEgressHosts('slack.com=fdaa:0:1::2, API.Typeform.com = 203.0.113.9 | [FDAA::3]'),
    ).toEqual({
      'slack.com': ['fdaa:0:1::2'],
      'api.typeform.com': ['203.0.113.9', 'fdaa::3'],
    });
    expect(parseEgressHosts('vendor=127.0.0.1')).toEqual({ vendor: ['127.0.0.1'] });
  });

  it('round-trips through formatEgressHosts', () => {
    const spec = 'slack.com=fdaa:0:1::2,api.typeform.com=203.0.113.9|fdaa::3';
    expect(formatEgressHosts(parseEgressHosts(spec))).toBe(spec);
  });

  it.each([
    ['slack.com', 'exactly one host=ip'],
    ['slack.com=1.2.3.4=5', 'exactly one host=ip'],
    ['=1.2.3.4', 'has no hostname'],
    ['slack.com=', 'empty address'],
    ['slack.com=1.2.3.4|', 'empty address'],
    ['slack.com=1.2.3.4,,zoom.us=1.2.3.4', 'empty entry'],
    ['slack.com=1.2.3.4,', 'empty entry'],
    ['slack.com=mock.internal', 'not an IP literal'],
    ['slack.com=1.2.3', 'not an IP literal'],
    ['slack.com=fe80::1%eth0', 'not an IP literal'],
    ['slack.com=1.2.3.4|1.2.3.4', 'twice'],
    ['*.slack.com=1.2.3.4', 'wildcard'],
    ['slack.com:443=1.2.3.4', 'port'],
    ['127.0.0.1=1.2.3.4', 'IP address'],
    ['[::1]=1.2.3.4', 'IP address'],
    ['::1=1.2.3.4', 'IP address'],
    ['1.2.3=1.2.3.4', 'read as an IP address'],
    ['vendor.0x7f=1.2.3.4', 'read as an IP address'],
    ['slack.com.=1.2.3.4', 'invalid hostname'],
    ['under_score.com=1.2.3.4', 'invalid hostname'],
    ['-slack.com=1.2.3.4', 'invalid hostname'],
  ])('refuses %s', (value, why) => {
    expect(() => parseEgressHosts(value)).toThrow(why);
  });

  it('refuses a duplicate host, however it is spelled', () => {
    expect(() => parseEgressHosts('slack.com=1.2.3.4,SLACK.com=5.6.7.8')).toThrow(
      'names slack.com a second time',
    );
  });

  it('names the bad entry and repeats no other', () => {
    let message = '';
    try {
      parseEgressHosts('good.example=198.51.100.7,bad.example=not-an-ip');
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('OCMGR_EGRESS_HOSTS entry "bad.example=not-an-ip"');
    expect(message).not.toContain('198.51.100.7');
    expect(message).not.toContain('good.example');
  });
});

describe('configureEgress hosts', () => {
  afterEach(() => configureEgress('allow'));

  it('stores the map, replaces it on every call and leaves it on a bad one', () => {
    configureEgress('deny', { hosts: { 'Vendor.Example': ['127.0.0.1'] } });
    expect(egressHosts()).toEqual({ 'vendor.example': ['127.0.0.1'] });
    expect(() => configureEgress('deny', { hosts: { 'vendor.example': ['mock'] } })).toThrow(
      'not an IP literal',
    );
    expect(egressHosts()).toEqual({ 'vendor.example': ['127.0.0.1'] });
    configureEgress('deny');
    expect(egressHosts()).toEqual({});
  });
});

describe('a mapped host in egressFetch', () => {
  const host = 'vendor.loadtest.invalid';
  let server: Server;
  let port: number;
  const originalCAs = getCACertificates();
  const seen: { host: string | undefined; url: string | undefined }[] = [];
  // A name that resolves nowhere: reaching the server proves the map, not DNS, chose it.
  const unresolvable = vi.fn(async () => {
    throw new Error('no DNS in this test');
  });

  beforeAll(async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ocmgr-egress-tls-'));
    const keyPath = join(dir, 'key.pem');
    let key: Buffer;
    let cert: Buffer;
    try {
      cert = execFileSync(
        'openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-nodes',
          '-days',
          '1',
          '-subj',
          `/CN=${host}`,
          '-addext',
          `subjectAltName=DNS:${host},IP:127.0.0.1`,
          '-keyout',
          keyPath,
        ],
        { stdio: ['ignore', 'pipe', 'ignore'] },
      );
      key = await readFile(keyPath);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    setDefaultCACertificates([...originalCAs, cert]);
    server = createServer({ key, cert }, (req, res) => {
      seen.push({ host: req.headers.host, url: req.url });
      if (req.url === '/moved') {
        res.writeHead(302, { location: '/ok' });
        res.end();
        return;
      }
      res.end('mock vendor');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    setDefaultCACertificates(originalCAs);
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  afterEach(() => {
    configureEgress('allow');
    seen.length = 0;
    unresolvable.mockClear();
  });

  for (const policy of ['allow', 'deny'] as const) {
    it(`requires HTTPS for a mapped name before lookup or fetch under ${policy}`, async () => {
      configureEgress(policy, { hosts: { [host]: ['127.0.0.1'] } });
      const native = vi.fn(globalThis.fetch);
      const send = egressFetch(policy, native, { lookup: unresolvable });
      for (const name of [host, `${host}.`]) {
        await expect(send(`http://${name}:${port}/`)).rejects.toThrow('require HTTPS');
      }
      expect(unresolvable).not.toHaveBeenCalled();
      expect(native).not.toHaveBeenCalled();
    });

    it(`checks the mapped hostname against the mock's certificate under ${policy}`, async () => {
      const other = 'other.loadtest.invalid';
      configureEgress(policy, { hosts: { [other]: ['127.0.0.1'] } });
      await expect(egressFetch(policy)(`https://${other}:${port}/`)).rejects.toMatchObject({
        cause: { code: 'ERR_TLS_CERT_ALTNAME_INVALID' },
      });
      expect(seen).toEqual([]);
    });

    for (const [label, nativeFetch] of [
      ['undici', undiciFetch as unknown as typeof fetch],
      ['global', globalThis.fetch],
    ] as const) {
      it(`connects to the mapped address with the original Host under ${policy} (${label} fetch)`, async () => {
        configureEgress(policy, { hosts: { [host]: ['127.0.0.1'] } });
        const send = egressFetch(policy, nativeFetch, { lookup: unresolvable });
        const response = await send(`https://${host}:${port}/v1/users?page=2`);
        expect(await response.text()).toBe('mock vendor');
        expect(seen).toEqual([{ host: `${host}:${port}`, url: '/v1/users?page=2' }]);
        expect(unresolvable).not.toHaveBeenCalled();
      });

      it(`refuses a redirect from a mapped host under ${policy} (${label} fetch)`, async () => {
        configureEgress(policy, { hosts: { [host]: ['127.0.0.1'] } });
        await expect(
          egressFetch(policy, nativeFetch)(`https://${host}:${port}/moved`),
        ).rejects.toThrow();
        expect(seen).toEqual([{ host: `${host}:${port}`, url: '/moved' }]);
      });
    }
  }

  it('still refuses an unmapped private host under deny, and leaves allow alone', async () => {
    configureEgress('deny', { hosts: { [host]: ['127.0.0.1'] } });
    const native = vi.fn(globalThis.fetch);
    const deny = egressFetch('deny', native, { lookup: unresolvable });
    await expect(deny(`http://127.0.0.1:${port}/`)).rejects.toThrow('denied');
    await expect(deny(`http://other.${host}:${port}/`)).rejects.toThrow('denied');
    expect(native).not.toHaveBeenCalled();
    configureEgress('allow', { hosts: { [host]: ['127.0.0.1'] } });
    const response = await egressFetch('allow', globalThis.fetch)(`https://127.0.0.1:${port}/x`);
    expect(await response.text()).toBe('mock vendor');
    expect(seen).toEqual([{ host: `127.0.0.1:${port}`, url: '/x' }]);
  });

  it('forgets the mapping when the configuration is replaced', async () => {
    configureEgress('deny', { hosts: { [host]: ['127.0.0.1'] } });
    configureEgress('deny');
    await expect(
      egressFetch('deny', globalThis.fetch, { lookup: unresolvable })(`https://${host}:${port}/`),
    ).rejects.toThrow('denied');
    expect(seen).toEqual([]);
  });
});
