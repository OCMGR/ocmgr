import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { CliError } from '../cli-error.js';

/**
 * The age identity, as bytes to hand to `age -d -i -`.
 *
 * Either the key itself or a path to the file `age-keygen -o` wrote, because
 * both are what people have: an operator has a file, a container has an
 * environment variable, and refusing one of them would mean somebody pasting a
 * private key into a shell command that ends up in their history.
 */
export async function readIdentity(
  explicit: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const value = explicit ?? env.OCMGR_BACKUP_PRIVKEY;
  if (value === undefined || value === '') {
    throw new CliError(
      'CONFIG',
      'this dump is encrypted and no age identity was given',
      'Pass --privkey with the key or the path to it, or set OCMGR_BACKUP_PRIVKEY. Use the private identity that matches the recipient of this dump.',
    );
  }
  if (value.startsWith('AGE-SECRET-KEY-')) return `${value.trim()}\n`;
  const text = await readFile(value, 'utf8').catch(() => {
    throw new CliError(
      'CONFIG',
      'the configured age identity is neither a key nor a readable file',
      'A key starts `AGE-SECRET-KEY-PQ-1` (or `AGE-SECRET-KEY-1` for a classic key); a path is what `age-keygen -pq -o backup-key.txt` wrote.',
    );
  });
  if (!text.includes('AGE-SECRET-KEY-')) {
    throw new CliError(
      'CONFIG',
      'the configured file holds no age identity',
      'Point to the identity file saved by age-keygen when the backup recipient was generated.',
    );
  }
  return text;
}

/** Ask age to parse the native identity file without exposing it in argv or diagnostics. */
export async function hasUsableIdentity(env: NodeJS.ProcessEnv): Promise<boolean> {
  const identity = await readIdentity(undefined, env);
  // Only native identities are configured here. Do not invoke age plugins or
  // other identity-file handlers while running a health check.
  const keys = identity.split(/\r?\n/).filter((line) => line && !line.startsWith('#'));
  if (!keys.length || !keys.every((key) => key.startsWith('AGE-SECRET-KEY-'))) return false;
  return new Promise((resolve) => {
    const child = spawn('age-keygen', ['-y'], { stdio: ['pipe', 'pipe', 'ignore'] });
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      output += chunk;
    });
    child.once('error', () => resolve(false));
    child.once('close', (code) => {
      const recipients = output.trim().split(/\s+/).filter(Boolean);
      const target = env.OCMGR_BACKUP_PUBKEY;
      resolve(code === 0 && (target ? recipients.includes(target) : recipients.length > 0));
    });
    child.stdin.on('error', () => resolve(false));
    child.stdin.end(identity);
  });
}
