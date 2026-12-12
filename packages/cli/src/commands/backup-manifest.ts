import { z } from 'zod';
import { CliError } from '../cli-error.js';

/** The length and SHA-256 describe the on-disk bytes, including encryption. */
export const BackupManifestSchema = z.object({
  version: z.union([z.literal(1), z.literal(2)]),
  startedAt: z.iso.datetime({ offset: true }),
  finishedAt: z.iso.datetime({ offset: true }),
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
});
export type BackupManifest = z.infer<typeof BackupManifestSchema>;
export type RemoteCopy = NonNullable<BackupManifest['remote']>;

export function parseBackupManifest(parsed: unknown): BackupManifest {
  if (
    typeof parsed === 'object' &&
    parsed !== null &&
    'version' in parsed &&
    typeof parsed.version === 'number' &&
    parsed.version > 2
  ) {
    throw new CliError(
      'CONFIG',
      `this manifest is version ${parsed.version} and this ocmgr understands 2`,
      'The dump was taken by a newer ocmgr. Restore it with that version, or read the manifest by hand — it is JSON, and the fields this one needs are `migrations` and `rows`.',
    );
  }
  const result = BackupManifestSchema.safeParse(parsed);
  if (!result.success)
    throw new CliError('CONFIG', 'The backup manifest has invalid or missing fields.');
  return result.data;
}
