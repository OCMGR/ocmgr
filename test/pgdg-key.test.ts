/**
 * Verify the signing key for `postgresql-client-17` in the shipped image.
 *
 * The Dockerfile trusts `deploy/pgdg-ACCC4CF8.asc` for the PGDG apt repository,
 * over plain HTTP: trust rests on the signature rather than the transport.
 * The vendored key therefore anchors trust in a binary that reads tenant data.
 * Reviewing the armoured key's base64 does not establish who owns it.
 *
 * The Dockerfile pins the file's SHA-256 and fails the build if it differs.
 * These tests tie that digest to PostgreSQL's published key fingerprint.
 * Both checks are needed: the digest alone does not identify the key's owner,
 * and the fingerprint alone does not ensure the build uses the checked file.
 *
 * PostgreSQL publishes the fingerprint as
 * B97B 0AFC AA1A 47F0 44F2 44A0 7FCC 7D46 ACCC 4CF8 (which is where the file's
 * name comes from) at <https://www.postgresql.org/media/keys/ACCC4CF8.asc>.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ROOT } from './workspace.js';

const KEY = join(ROOT, 'deploy', 'pgdg-ACCC4CF8.asc');
const DOCKERFILE = join(ROOT, 'Dockerfile');

/** The armour's payload, without the header, the CRC-24 line or the footer. */
function dearmour(text: string): Buffer {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l.startsWith('-----BEGIN PGP PUBLIC KEY BLOCK'));
  const end = lines.findIndex((l) => l.startsWith('-----END PGP PUBLIC KEY BLOCK'));
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const body = lines
    .slice(start + 1, end)
    // Armour headers ("Version: …") run until the first blank line; the CRC is
    // the one line beginning with `=`.
    .filter((l) => l.trim() !== '' && !l.startsWith('=') && !/^[A-Za-z-]+: /.test(l));
  return Buffer.from(body.join(''), 'base64');
}

/**
 * The v4 fingerprint of the first packet: SHA-1 over `0x99`, the two-byte
 * length, and the public-key packet body (RFC 4880 §12.2).
 *
 * SHA-1 because that is what OpenPGP v4 specifies — it is the identifier's
 * definition, not a security choice made here, and the digest pinned in the
 * Dockerfile is the SHA-256 that actually gates the build.
 */
function fingerprint(packets: Buffer): string {
  // Old-format packet header: bit 7 set, bit 6 clear, tag in bits 5-2.
  const tag = (packets[0] as number) & 0x3f;
  expect((packets[0] as number) & 0xc0).toBe(0x80);
  expect(tag >> 2).toBe(6); // A public key packet, not a signature or a user id.
  const lengthType = tag & 0x03;
  const lengthBytes = lengthType === 0 ? 1 : lengthType === 1 ? 2 : 4;
  const length = packets.readUIntBE(1, lengthBytes);
  const body = packets.subarray(1 + lengthBytes, 1 + lengthBytes + length);
  expect(body[0]).toBe(4); // OpenPGP version 4.
  const prefix = Buffer.from([0x99, (length >> 8) & 0xff, length & 0xff]);
  return createHash('sha1')
    .update(Buffer.concat([prefix, body]))
    .digest('hex')
    .toUpperCase();
}

describe('the PGDG signing key the image trusts', () => {
  const text = readFileSync(KEY, 'utf8');

  it('is the key PostgreSQL publishes, by fingerprint', () => {
    expect(fingerprint(dearmour(text))).toBe('B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8');
  });

  it('is the exact file the Dockerfile pins, by digest', () => {
    const digest = createHash('sha256').update(readFileSync(KEY)).digest('hex');
    const dockerfile = readFileSync(DOCKERFILE, 'utf8');
    // The pin has to be *in the RUN that uses it*, not merely somewhere in the
    // file: a digest in a comment is a claim, and `sha256sum -c` is a check.
    expect(dockerfile).toMatch(
      new RegExp(`echo '${digest}\\s+/usr/share/keyrings/pgdg\\.asc'[\\s\\\\]*\\|\\s*sha256sum -c`),
    );
  });

  it('is named for its own fingerprint, so the two cannot drift apart silently', () => {
    // `pgdg-ACCC4CF8.asc` — the short id is the last eight hex of the
    // fingerprint, which is how PostgreSQL publishes it and how a reader checks
    // the file against the website without running anything.
    expect(fingerprint(dearmour(text)).endsWith('ACCC4CF8')).toBe(true);
  });
});
