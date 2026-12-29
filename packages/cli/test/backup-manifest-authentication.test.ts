import { generateKeyPairSync } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  type BackupManifest,
  backupKeyPairProblem,
  backupSigningKeyProblem,
  backupVerificationKeysProblem,
  parseBackupManifest,
  signBackupManifest,
  type UnsignedBackupManifest,
  verifyRemoteBackupManifest,
} from '../src/commands/backup-manifest.js';

function signingKeys(): { privateKey: string; publicKey: string } {
  const pair = generateKeyPairSync('ed25519');
  return {
    privateKey: Buffer.from(pair.privateKey.export({ format: 'der', type: 'pkcs8' })).toString(
      'base64',
    ),
    publicKey: Buffer.from(pair.publicKey.export({ format: 'der', type: 'spki' })).toString(
      'base64',
    ),
  };
}

const bucket = 'backups';
const objectKey = 'nightly/ocmgr-20261201T030000.000001Z-0123456789abcdef0123456789abcdef.dump.age';

const object = { bucket, key: objectKey };

function unsignedManifest(): UnsignedBackupManifest {
  return {
    version: 3,
    format: 'postgresql-custom',
    startedAt: '2026-12-01T03:00:00.000001Z',
    finishedAt: '2026-12-01T03:01:00.000001Z',
    file: objectKey.slice(objectKey.lastIndexOf('/') + 1),
    bytes: 4096,
    sha256: 'a'.repeat(64),
    encrypted: true,
    recipient: `age1pq1${'q'.repeat(60)}`,
    source: 'database.internal:5432/ocmgr',
    serverVersion: '17.2',
    migrations: 400,
    rows: { members: 3, workspaces: 1 },
    excludedTableData: ['pgboss.archive'],
    snapshot: true,
    remote: {
      url: `https://storage.example.invalid/backups/${objectKey}`,
      bucket,
      key: objectKey,
      verified: true,
      etag: null,
    },
    onlyTables: null,
  };
}

it('accepts a signed manifest from any explicitly trusted rotation key', () => {
  const producer = signingKeys();
  const historical = signingKeys();
  const parsed = parseBackupManifest(
    JSON.parse(JSON.stringify(signBackupManifest(unsignedManifest(), producer.privateKey))),
  );

  expect(
    verifyRemoteBackupManifest(parsed, object, `${historical.publicKey}, ${producer.publicKey}`),
  ).toBe(true);
});

it.each([
  ['digest', (manifest: BackupManifest) => ({ ...manifest, sha256: 'b'.repeat(64) })],
  ['size', (manifest: BackupManifest) => ({ ...manifest, bytes: manifest.bytes + 1 })],
  [
    'format',
    (manifest: BackupManifest) => {
      const modified = { ...manifest };
      delete modified.format;
      return modified;
    },
  ],
  [
    'creation time',
    (manifest: BackupManifest) => ({ ...manifest, startedAt: '2026-12-02T03:00:00.000001Z' }),
  ],
  ['rows', (manifest: BackupManifest) => ({ ...manifest, rows: { ...manifest.rows, members: 2 } })],
  ['migrations', (manifest: BackupManifest) => ({ ...manifest, migrations: 399 })],
  ['snapshot', (manifest: BackupManifest) => ({ ...manifest, snapshot: false })],
  [
    'bucket',
    (manifest: BackupManifest) => ({
      ...manifest,
      remote: manifest.remote === null ? null : { ...manifest.remote, bucket: 'other-backups' },
    }),
  ],
  [
    'recipient',
    (manifest: BackupManifest) => ({ ...manifest, recipient: `age1pq1${'p'.repeat(60)}` }),
  ],
  [
    'object key',
    (manifest: BackupManifest) => ({
      ...manifest,
      remote:
        manifest.remote === null
          ? null
          : { ...manifest.remote, key: `replaced/${manifest.remote.key}` },
    }),
  ],
] as const)('rejects a signed manifest with a modified %s', (_field, modify) => {
  const producer = signingKeys();
  const signed = signBackupManifest(unsignedManifest(), producer.privateKey);
  expect(() => verifyRemoteBackupManifest(modify(signed), object, producer.publicKey)).toThrow(
    'signature is invalid',
  );
});

it('rejects a valid signed archive moved to a different object key', () => {
  const producer = signingKeys();
  const signed = signBackupManifest(unsignedManifest(), producer.privateKey);
  expect(() =>
    verifyRemoteBackupManifest(
      signed,
      { bucket, key: `replaced/${objectKey}` },
      producer.publicKey,
    ),
  ).toThrow('names a different bucket or object key');
});

it('rejects a valid signed archive copied from another instance’s bucket', () => {
  const shared = signingKeys();
  const signed = signBackupManifest(unsignedManifest(), shared.privateKey);
  expect(() =>
    verifyRemoteBackupManifest(
      signed,
      { bucket: 'other-backups', key: objectKey },
      shared.publicKey,
    ),
  ).toThrow('names a different bucket or object key');
});

it('rejects unsigned and untrusted remote manifests', () => {
  const producer = signingKeys();
  const stranger = signingKeys();
  const signed = signBackupManifest(unsignedManifest(), producer.privateKey);
  const unsigned = { ...signed };
  unsigned.version = 2;
  delete unsigned.format;
  delete unsigned.signature;

  expect(() => verifyRemoteBackupManifest(unsigned, object, producer.publicKey)).toThrow(
    'This backup is not signed',
  );
  expect(() => verifyRemoteBackupManifest(null, object, producer.publicKey)).toThrow('no manifest');
  expect(() => verifyRemoteBackupManifest(signed, object, stranger.publicKey)).toThrow(
    'not signed by a trusted key',
  );
});

it.each([undefined, '', ' '])('checks nothing, and says so, with no trusted key (%j)', (keys) => {
  const signed = signBackupManifest(unsignedManifest(), signingKeys().privateKey);
  expect(verifyRemoteBackupManifest(signed, object, keys)).toBe(false);
  expect(verifyRemoteBackupManifest(null, object, keys)).toBe(false);
});

it('refuses keys that are set and unusable, and leaves unset ones alone', () => {
  const pair = signingKeys();
  for (const unset of [undefined, '', ' ']) {
    expect(backupSigningKeyProblem(unset)).toBeNull();
    expect(backupVerificationKeysProblem(unset)).toBeNull();
  }
  expect(backupSigningKeyProblem(pair.privateKey)).toBeNull();
  expect(backupVerificationKeysProblem(pair.publicKey)).toBeNull();
  // Each half in the other's place, and an RSA key, are the mistakes to expect.
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const rsaPrivate = rsa.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
  const rsaPublic = rsa.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  for (const bad of [pair.publicKey, rsaPrivate, 'not a key'])
    expect(backupSigningKeyProblem(bad)?.detail).toContain('OCMGR_BACKUP_SIGNING_KEY');
  for (const bad of [pair.privateKey, rsaPublic, `${pair.publicKey},`])
    expect(backupVerificationKeysProblem(bad)?.detail).toContain('OCMGR_BACKUP_VERIFY_KEYS');
});

it('notices a trusted list that would refuse what this instance signs', () => {
  const current = signingKeys();
  const old = signingKeys();
  expect(backupKeyPairProblem(current.privateKey, old.publicKey)?.detail).toContain(
    'does not include',
  );
  expect(
    backupKeyPairProblem(current.privateKey, `${old.publicKey},${current.publicKey}`),
  ).toBeNull();
  expect(backupKeyPairProblem(undefined, old.publicKey)).toBeNull();
  expect(backupKeyPairProblem(current.privateKey, undefined)).toBeNull();
});
