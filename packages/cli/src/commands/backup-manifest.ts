import {
  createHash,
  createPrivateKey,
  createPublicKey,
  type KeyObject,
  sign,
  verify,
} from 'node:crypto';
import { z } from 'zod';
import { CliError } from '../cli-error.js';

const BackupManifestSignatureSchema = z.object({
  algorithm: z.literal('ed25519'),
  keyId: z.string().regex(/^[0-9a-f]{64}$/),
  value: z.string().refine(
    (value) => {
      const decoded = Buffer.from(value, 'base64');
      return decoded.length === 64 && decoded.toString('base64') === value;
    },
    { message: 'must be a canonical Ed25519 signature' },
  ),
});

export const BackupTimestampSchema = z.iso.datetime({ offset: true });

/** The length and SHA-256 describe the on-disk bytes, including encryption. */
export const BackupManifestSchema = z
  .object({
    version: z.union([z.literal(1), z.literal(2), z.literal(3)]),
    /** Signed manifests state the pg_dump archive format instead of relying on its suffix. */
    format: z.literal('postgresql-custom').optional(),
    startedAt: BackupTimestampSchema,
    finishedAt: BackupTimestampSchema,
    file: z.string().min(1),
    bytes: z.int().nonnegative(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/i),
    encrypted: z.boolean(),
    recipient: z.string().nullable(),
    source: z.string(),
    serverVersion: z.string(),
    migrations: z.int().nonnegative(),
    rows: z.record(z.string(), z.int().nonnegative()),
    excludedTableData: z.array(z.string()),
    // Defaults let manifests without snapshot, remote copy or table selection load.
    snapshot: z.boolean().default(false),
    remote: z
      .object({
        url: z.string(),
        key: z.string(),
        verified: z.boolean(),
        etag: z.string().nullable(),
      })
      .nullable()
      .default(null),
    onlyTables: z.array(z.string()).nullable().default(null),
    outpostTables: z.record(z.string(), z.string()).optional(),
    signature: BackupManifestSignatureSchema.optional(),
  })
  .superRefine((manifest, context) => {
    if (manifest.version === 3) {
      if (manifest.format === undefined) {
        context.addIssue({ code: 'custom', message: 'version 3 requires an archive format' });
      }
      if (manifest.remote === null) {
        context.addIssue({ code: 'custom', message: 'version 3 requires an object key' });
      }
      if (manifest.signature === undefined) {
        context.addIssue({ code: 'custom', message: 'version 3 requires a signature' });
      }
    } else if (manifest.signature !== undefined || manifest.format !== undefined) {
      context.addIssue({ code: 'custom', message: 'legacy manifests cannot carry v3 fields' });
    }
  });
export type BackupManifest = z.infer<typeof BackupManifestSchema>;
export type RemoteCopy = NonNullable<BackupManifest['remote']>;
export type UnsignedBackupManifest = Omit<BackupManifest, 'format' | 'signature' | 'version'> & {
  version: 3;
  format: 'postgresql-custom';
};

export interface BackupSigningProblem {
  detail: string;
  hint: string;
}

function decodeDer(value: string): Buffer {
  const decoded = Buffer.from(value, 'base64');
  if (decoded.length === 0 || decoded.toString('base64') !== value) {
    throw new Error('not canonical base64');
  }
  return decoded;
}

function privateSigningKey(value: string): KeyObject {
  const key = createPrivateKey({ key: decodeDer(value), format: 'der', type: 'pkcs8' });
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('not an Ed25519 private key');
  return key;
}

function publicVerificationKey(value: string): KeyObject {
  const key = createPublicKey({ key: decodeDer(value), format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('not an Ed25519 public key');
  return key;
}

function publicDer(key: KeyObject): Buffer {
  const publicKey = key.type === 'public' ? key : createPublicKey(key);
  return Buffer.from(publicKey.export({ format: 'der', type: 'spki' }));
}

function keyId(key: KeyObject): string {
  return createHash('sha256').update(publicDer(key)).digest('hex');
}

/** Sort every object key so equivalent parsed JSON has exactly one signed representation. */
function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (typeof value !== 'object' || value === null) return value;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    const child = (value as Record<string, unknown>)[key];
    if (child !== undefined) sorted[key] = canonicalValue(child);
  }
  return sorted;
}

function signaturePayload(manifest: BackupManifest | UnsignedBackupManifest): Buffer {
  const payload = { ...manifest } as Partial<BackupManifest>;
  delete payload.signature;
  return Buffer.from(JSON.stringify(canonicalValue(payload)), 'utf8');
}

export function backupSigningKeyProblem(
  value: string | null | undefined,
): BackupSigningProblem | null {
  if (value === undefined || value === null || value === '') {
    return {
      detail:
        'An S3 backup requires OCMGR_BACKUP_SIGNING_KEY so its manifest can be authenticated during restore.',
      hint: 'Set OCMGR_BACKUP_SIGNING_KEY to a base64 PKCS#8 Ed25519 private key kept separately from the object-store credential. For a local-only backup use `ocmgr backup --no-upload`.',
    };
  }
  try {
    privateSigningKey(value);
    return null;
  } catch {
    return {
      detail: 'OCMGR_BACKUP_SIGNING_KEY is not a base64 PKCS#8 Ed25519 private key.',
      hint: 'Generate a dedicated Ed25519 key and configure its base64 DER private half here; pin the public half in OCMGR_BACKUP_VERIFY_KEYS on every restore runner.',
    };
  }
}

/** Add producer authenticity after the archive upload has supplied its exact object key. */
export function signBackupManifest(
  manifest: UnsignedBackupManifest,
  encodedPrivateKey: string,
): BackupManifest {
  const problem = backupSigningKeyProblem(encodedPrivateKey);
  if (problem !== null) throw new CliError('CONFIG', problem.detail, problem.hint);
  const privateKey = privateSigningKey(encodedPrivateKey);
  const id = keyId(privateKey);
  const normalized = BackupManifestSchema.safeParse({
    ...manifest,
    signature: {
      algorithm: 'ed25519',
      keyId: id,
      value: Buffer.alloc(64).toString('base64'),
    },
  });
  if (!normalized.success) {
    throw new CliError('CONFIG', 'The backup manifest cannot be signed because it is invalid.');
  }
  const signature = sign(null, signaturePayload(normalized.data), privateKey);
  return {
    ...normalized.data,
    signature: { algorithm: 'ed25519', keyId: id, value: signature.toString('base64') },
  };
}

function verificationKeys(value: string | undefined): Map<string, KeyObject> {
  if (value === undefined || value === '') {
    throw new CliError(
      'CONFIG',
      'No trusted backup manifest verification keys are configured.',
      'Set OCMGR_BACKUP_VERIFY_KEYS to the comma-separated base64 SPKI Ed25519 public keys trusted to produce backups. Keep old public keys until their backups expire.',
    );
  }
  try {
    const keys = value.split(',').map((encoded) => publicVerificationKey(encoded));
    if (keys.length === 0) throw new Error('empty key list');
    return new Map(keys.map((key) => [keyId(key), key]));
  } catch {
    throw new CliError(
      'CONFIG',
      'OCMGR_BACKUP_VERIFY_KEYS contains an invalid Ed25519 public key.',
      'Use comma-separated base64 SPKI DER public keys without whitespace.',
    );
  }
}

export function backupVerificationKeysProblem(
  value: string | undefined,
): BackupSigningProblem | null {
  try {
    verificationKeys(value);
    return null;
  } catch (error) {
    if (error instanceof CliError) {
      return {
        detail: error.message,
        hint: error.hint ?? 'Configure the trusted backup manifest public keys.',
      };
    }
    throw error;
  }
}

/** Authenticate remote provenance and bind a valid manifest to the selected object key. */
export function verifyRemoteBackupManifest(
  manifest: BackupManifest | null,
  objectKey: string,
  encodedPublicKeys: string | undefined,
): asserts manifest is BackupManifest {
  if (manifest === null) {
    throw new CliError('CONFIG', 'The selected backup manifest is no longer available.');
  }
  if (manifest.version !== 3 || manifest.signature === undefined) {
    throw new CliError(
      'CONFIG',
      'Remote backups require a signed version 3 manifest.',
      'Select a backup created with OCMGR_BACKUP_SIGNING_KEY. Historical unsigned backups must be recovered from an independently trusted local copy.',
    );
  }
  const keys = verificationKeys(encodedPublicKeys);
  const publicKey = keys.get(manifest.signature.keyId);
  if (publicKey === undefined) {
    throw new CliError(
      'CONFIG',
      'The backup manifest was not signed by a trusted key.',
      'Add the producer public key to OCMGR_BACKUP_VERIFY_KEYS only after verifying it through an independent channel.',
    );
  }
  const signature = Buffer.from(manifest.signature.value, 'base64');
  if (!verify(null, signaturePayload(manifest), publicKey, signature)) {
    throw new CliError(
      'CONFIG',
      'The backup manifest signature is invalid.',
      'Do not restore this object. Select an intact backup produced by a trusted signing key.',
    );
  }
  if (manifest.remote?.key !== objectKey) {
    throw new CliError(
      'CONFIG',
      'The signed backup manifest names a different object key.',
      'Restore the exact object named by the manifest; signed manifests cannot be moved between archive keys.',
    );
  }
}

export function parseBackupManifest(parsed: unknown): BackupManifest {
  if (
    typeof parsed === 'object' &&
    parsed !== null &&
    'version' in parsed &&
    typeof parsed.version === 'number' &&
    parsed.version > 3
  ) {
    throw new CliError(
      'CONFIG',
      `this manifest is version ${parsed.version} and this ocmgr understands 3`,
      'The dump was taken by a newer ocmgr. Restore it with that version, or read the manifest by hand — it is JSON, and the fields this one needs are `migrations` and `rows`.',
    );
  }
  const result = BackupManifestSchema.safeParse(parsed);
  if (!result.success)
    throw new CliError('CONFIG', 'The backup manifest has invalid or missing fields.');
  return result.data;
}
