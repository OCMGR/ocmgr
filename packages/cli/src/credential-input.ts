import { readFileSync } from 'node:fs';
import type { z } from 'zod';
import { CliError } from './errors.js';

export interface CredentialOptions {
  credentials?: string;
  secret: string[];
  secretFile?: string;
}

/** Never include input, parser diagnostics or file contents in credential errors. */
export function credentialInput<T extends Record<string, string | null>>(
  opts: CredentialOptions,
  schema: z.ZodType<T>,
): T {
  if (opts.secretFile !== undefined && (opts.credentials !== undefined || opts.secret.length)) {
    throw new CliError('USAGE', '--secret-file cannot be combined with --credentials or --secret');
  }
  if (opts.secretFile === '-' && process.stdin.isTTY) {
    throw new CliError(
      'USAGE',
      '--secret-file - requires piped or redirected JSON, not a terminal',
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(
      opts.secretFile !== undefined
        ? readFileSync(opts.secretFile === '-' ? 0 : opts.secretFile, 'utf8')
        : (opts.credentials ?? '{}'),
    );
  } catch {
    throw new CliError(
      'USAGE',
      'Cannot read credential JSON; supply a readable file or valid JSON object',
    );
  }
  try {
    const record = schema.parse(raw);
    for (const entry of opts.secret) {
      const equal = entry.indexOf('=');
      if (equal < 1) throw new Error('Invalid secret');
      Object.defineProperty(record, entry.slice(0, equal), {
        value: entry.slice(equal + 1),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return schema.parse(record);
  } catch {
    throw new CliError(
      'USAGE',
      'Credentials require valid input names and non-empty strings; null removes an input on update only',
    );
  }
}
