/**
 * The default lookup is bounded and off the libuv thread pool (`createLookup`).
 *
 * `dns.lookup`'s getaddrinfo would hold one of the process's four pool threads
 * for as long as a silent name server takes, with no deadline of its own, so
 * eight avatar fetches to a domain with broken DNS would starve every file
 * read and new database connection in the process.
 */
import { createSocket } from 'node:dgram';
import { describe, expect, it } from 'vitest';
import {
  isPublicHost as proxyIsPublicHost,
  createLookup as proxyLookup,
} from '../../../deploy/events/egress-proxy.mjs';
import { createLookup, isPublicHost } from '../src/index.js';

/** A one-answer DNS server: A queries get `address`, anything else no data; or silence. */
async function dnsServer(address: string | null) {
  const socket = createSocket('udp4');
  socket.on('message', (msg, rinfo) => {
    if (address === null) return;
    let end = 12;
    while (msg[end] !== 0) end += (msg[end] as number) + 1;
    const question = msg.subarray(12, end + 5);
    const qtype = msg.readUInt16BE(end + 1);
    const header = Buffer.alloc(12);
    msg.copy(header, 0, 0, 2);
    header.writeUInt16BE(0x8180, 2);
    header.writeUInt16BE(1, 4);
    header.writeUInt16BE(qtype === 1 ? 1 : 0, 6);
    const answer =
      qtype === 1
        ? Buffer.concat([
            Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4]),
            Buffer.from(address.split('.').map(Number)),
          ])
        : Buffer.alloc(0);
    socket.send(Buffer.concat([header, question, answer]), rinfo.port, rinfo.address);
  });
  await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
  return { server: `127.0.0.1:${socket.address().port}`, close: () => socket.close() };
}

/**
 * A name server that answers A with `address` (or with no data, for `null`)
 * and answers AAAA with SERVFAIL, or never answers it at all.
 */
async function brokenAaaaServer(address: string | null, aaaa: 'servfail' | 'silent') {
  const socket = createSocket('udp4');
  socket.on('message', (msg, rinfo) => {
    let end = 12;
    while (msg[end] !== 0) end += (msg[end] as number) + 1;
    const question = msg.subarray(12, end + 5);
    const qtype = msg.readUInt16BE(end + 1);
    if (qtype !== 1 && aaaa === 'silent') return;
    const answered = qtype === 1 && address !== null;
    const header = Buffer.alloc(12);
    msg.copy(header, 0, 0, 2);
    header.writeUInt16BE(qtype === 1 ? 0x8180 : 0x8182, 2);
    header.writeUInt16BE(1, 4);
    header.writeUInt16BE(answered ? 1 : 0, 6);
    const answer = answered
      ? Buffer.concat([
          Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4]),
          Buffer.from((address as string).split('.').map(Number)),
        ])
      : Buffer.alloc(0);
    socket.send(Buffer.concat([header, question, answer]), rinfo.port, rinfo.address);
  });
  await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
  return { server: `127.0.0.1:${socket.address().port}`, close: () => socket.close() };
}

// A failure of ONE family must not fail the whole lookup: a public host whose
// name server answers A but SERVFAILs or drops AAAA would otherwise be refused
// as "private or unresolved" under OCMGR_EGRESS_PRIVATE=deny, and for every
// avatar fetch on every install. The events image's egress proxy carries a copy
// of the same lookup (`deploy/events/egress-proxy.mjs`); both implementations
// share these checks.
describe.each([
  { name: '@ocmgr/egress', createLookup, isPublicHost },
  { name: 'the events egress proxy', createLookup: proxyLookup, isPublicHost: proxyIsPublicHost },
])('$name, when one address family fails', (impl) => {
  for (const mode of ['servfail', 'silent'] as const) {
    it(`admits a public host whose AAAA query ${mode === 'servfail' ? 'SERVFAILs' : 'is dropped'}, on its A answer`, async () => {
      const dns = await brokenAaaaServer('93.184.215.14', mode);
      try {
        const lookup = impl.createLookup({
          servers: [dns.server],
          timeoutMs: 200,
          tries: 1,
          deadlineMs: 2000,
        });
        expect(await impl.isPublicHost('hooks.example.com', lookup)).toEqual({
          ok: true,
          addresses: ['93.184.215.14'],
        });
      } finally {
        dns.close();
      }
    });
  }

  it('keeps the family that answered when the deadline cuts the other short', async () => {
    const dns = await brokenAaaaServer('93.184.215.14', 'silent');
    try {
      // The per-query timeout is longer than the deadline: the deadline cancels AAAA.
      const lookup = impl.createLookup({
        servers: [dns.server],
        timeoutMs: 5000,
        tries: 1,
        deadlineMs: 500,
      });
      const started = Date.now();
      expect(await lookup('hooks.example.com')).toEqual(['93.184.215.14']);
      expect(Date.now() - started).toBeLessThan(1500);
    } finally {
      dns.close();
    }
  });

  it('still fails when one family failed and the other had no records', async () => {
    const dns = await brokenAaaaServer(null, 'servfail');
    try {
      const lookup = impl.createLookup({ servers: [dns.server], timeoutMs: 200, tries: 1 });
      await expect(lookup('hooks.example.com')).rejects.toMatchObject({ code: 'ESERVFAIL' });
      expect(await impl.isPublicHost('hooks.example.com', lookup)).toMatchObject({
        ok: false,
        why: expect.stringContaining('ESERVFAIL'),
      });
    } finally {
      dns.close();
    }
  });
});

it('resolves both families through c-ares and returns what it was told', async () => {
  const dns = await dnsServer('93.184.215.14');
  try {
    const lookup = createLookup({ servers: [dns.server], timeoutMs: 200, tries: 1 });
    expect(await lookup('hooks.example.com')).toEqual(['93.184.215.14']);
  } finally {
    dns.close();
  }
});

it('gives up on a name server that never answers, within its deadline', async () => {
  const dns = await dnsServer(null);
  try {
    const lookup = createLookup({
      servers: [dns.server],
      timeoutMs: 100,
      tries: 1,
      deadlineMs: 1000,
    });
    const started = Date.now();
    const verdict = await isPublicHost('slow.example', lookup);
    expect(verdict).toMatchObject({ ok: false });
    expect(Date.now() - started).toBeLessThan(1500);
  } finally {
    dns.close();
  }
});
