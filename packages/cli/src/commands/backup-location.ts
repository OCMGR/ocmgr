/** The bucket is also used as a DNS label and printed in backup diagnostics. */
const backupBucketLocation = /^s3:\/\/([A-Za-z0-9._-]+)(?:\/(.*))?$/;

/** Keep signed request parameters out of object names, manifests and diagnostics. */
export function parseBackupLocation(value: string): { bucket: string; prefix: string } | null {
  const match = backupBucketLocation.exec(value.trim());
  if (!match?.[1]) return null;
  const prefix = match[2] ?? '';
  const queryAt = prefix.indexOf('?');
  if (queryAt >= 0) {
    const names = new URLSearchParams(prefix.slice(queryAt + 1)).keys();
    for (const name of names) {
      if (
        /^(?:X-Amz-(?:Credential|Signature|Security-Token)|AWSAccessKeyId|Signature)$/i.test(name)
      )
        return null;
    }
  }
  return { bucket: match[1], prefix: prefix.replace(/^\/+|\/+$/g, '') };
}

/** Backup credentials come from the AWS variables. Only the origin and path are used. */
export function validBackupEndpoint(value: string): boolean {
  if (!/^https?:\/\//.test(value) || !URL.canParse(value)) return false;
  const url = new URL(value);
  return !url.username && !url.password && !url.search && !url.hash;
}
