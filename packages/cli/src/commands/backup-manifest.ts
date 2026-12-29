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
        /** Signed manifests name their bucket, so two instances with one key cannot swap dumps. */
        bucket: z.string().min(1).optional(),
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
      } else if (manifest.remote.bucket === undefined) {
        context.addIssue({ code: 'custom', message: 'version 3 requires a bucket' });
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
  const encoded = value.trim();
  const decoded = Buffer.from(encoded, 'base64');
  if (decoded.length === 0 || decoded.toString('base64') !== encoded) {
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

/**
 * Sort every object key so equivalent parsed JSON has exactly one signed representation.
 *
 * What is signed is the manifest as this schema reads it, so a new field needs a
 * new manifest version: an older reader would drop it and then refuse the signature.
 */
function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, child]) => child !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, child]) => [key, canonicalValue(child)]),
  );
}

function signaturePayload(manifest: BackupManifest | UnsignedBackupManifest): Buffer {
  const payload = { ...manifest } as Partial<BackupManifest>;
  delete payload.signature;
  return Buffer.from(JSON.stringify(canonicalValue(payload)), 'utf8');
}

function isSet(value: string | null | undefined): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * Whether new remote manifests are signed. Without a key they are not, and the
 * backup still runs: an instance that upgrades before it has a key must not stop
 * having backups. `doctor` says which of the two it is.
 */
export function backupSigningConfigured(value: string | null | undefined): value is string {
  return isSet(value);
}

/** Whether a remote restore accepts only signed manifests. */
export function backupVerificationConfigured(value: string | null | undefined): value is string {
  return isSet(value);
}

/** A key that is set and unusable. An unset one is not a problem here. */
export function backupSigningKeyProblem(
  value: string | null | undefined,
): BackupSigningProblem | null {
  if (!isSet(value)) return null;
  try {
    privateSigningKey(value);
    return null;
  } catch {
    return {
      detail: 'OCMGR_BACKUP_SIGNING_KEY is not a base64 PKCS#8 Ed25519 private key.',
      hint: 'Generate a pair with the command in deploy/.env.example. Set the private value here and the public value in OCMGR_BACKUP_VERIFY_KEYS wherever you restore. No backup is uploaded until this is corrected or removed.',
    };
  }
}

/** Both keys on one instance, where the public list would refuse what the private key signs. */
export function backupKeyPairProblem(
  signingKey: string | undefined,
  verifyKeys: string | undefined,
): BackupSigningProblem | null {
  if (!isSet(signingKey) || !isSet(verifyKeys)) return null;
  if (verificationKeys(verifyKeys).has(keyId(privateSigningKey(signingKey)))) return null;
  return {
    detail:
      'OCMGR_BACKUP_VERIFY_KEYS does not include the public half of OCMGR_BACKUP_SIGNING_KEY.',
    hint: 'A restore with these keys refuses every new backup. Add the matching public key to OCMGR_BACKUP_VERIFY_KEYS and keep the old ones until their backups expire.',
  };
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

function verificationKeys(value: string): Map<string, KeyObject> {
  try {
    const keys = value.split(',').map((encoded) => publicVerificationKey(encoded));
    return new Map(keys.map((key) => [keyId(key), key]));
  } catch {
    throw new CliError(
      'CONFIG',
      'OCMGR_BACKUP_VERIFY_KEYS contains an invalid Ed25519 public key.',
      'Use comma-separated base64 SPKI DER public keys.',
    );
  }
}

export function backupVerificationKeysProblem(
  value: string | undefined,
): BackupSigningProblem | null {
  if (!isSet(value)) return null;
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

/**
 * Authenticate a manifest from a bucket and bind it to the bucket and object it was chosen for.
 *
 * Only with OCMGR_BACKUP_VERIFY_KEYS set, and then there is no fallback: whoever
 * can replace the dump can also strip the signature, so an unsigned manifest is
 * refused exactly as a badly signed one is. Returns whether it was authenticated.
 */
export function verifyRemoteBackupManifest(
  manifest: BackupManifest | null,
  object: { bucket: string; key: string },
  encodedPublicKeys: string | undefined,
): boolean {
  if (!isSet(encodedPublicKeys)) return false;
  const keys = verificationKeys(encodedPublicKeys);
  if (manifest === null || manifest.version !== 3 || manifest.signature === undefined) {
    throw new CliError(
      'CONFIG',
      manifest === null
        ? 'This backup has no manifest, so its signature cannot be checked.'
        : 'This backup is not signed.',
      'OCMGR_BACKUP_VERIFY_KEYS is set, so a remote restore accepts only signed backups. For one you know was taken before signing was turned on, clear OCMGR_BACKUP_VERIFY_KEYS for that one command.',
    );
  }
  const publicKey = keys.get(manifest.signature.keyId);
  if (publicKey === undefined) {
    throw new CliError(
      'CONFIG',
      'The backup manifest was not signed by a trusted key.',
      'Add the public key of the instance that took it to OCMGR_BACKUP_VERIFY_KEYS, from your own record of it and not from the bucket.',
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
  if (manifest.remote?.bucket !== object.bucket || manifest.remote.key !== object.key) {
    throw new CliError(
      'CONFIG',
      'The signed backup manifest names a different bucket or object key.',
      'A signed backup is accepted only from the bucket and key it was uploaded to. Restore the original object.',
    );
  }
  return true;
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
