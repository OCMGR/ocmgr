/** stdout is data (JSON or text), stderr is progress and errors. */

import { cliText } from './cli-text.js';
import type { CliError } from './errors.js';

export interface Io {
  stdout(text: string): void;
  stderr(text: string): void;
}

export const processIo: Io = {
  stdout: (t) => process.stdout.write(t),
  stderr: (t) => process.stderr.write(t),
};

export class Output {
  constructor(
    readonly json: boolean,
    private readonly io: Io = processIo,
  ) {}

  /** JSON preserves the complete result; text shows tables and nested records. */
  result(data: unknown): void {
    if (this.json) {
      this.io.stdout(`${JSON.stringify(data, null, 2)}\n`);
      return;
    }
    if (typeof data === 'string') {
      this.io.stdout(data.endsWith('\n') ? data : `${data}\n`);
      return;
    }
    const rendered = human(data);
    this.io.stdout(`${rendered.lines.join('\n')}\n`);
    if (rendered.compact) this.io.stdout('\nUse --json for all fields and full values.\n');
  }

  /** Operational replies opt in; graph content keeps the stored words. */
  guidance(data: unknown): void {
    const visit = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(visit);
      if (!record(value)) return value;
      return Object.fromEntries(
        Object.entries(value).map(([key, child]) => [
          key,
          typeof child === 'string' && ['hint', 'message', 'reason', 'what_to_say'].includes(key)
            ? cliText(child)
            : visit(child),
        ]),
      );
    };
    this.result(visit(data));
  }

  /** Raw stdout (CSV and similar), regardless of mode. */
  raw(text: string): void {
    this.io.stdout(text);
  }

  /** Wait for the write callback. A closed pipe will never drain. */
  async rawAsync(text: string): Promise<boolean> {
    if (this.io !== processIo) {
      this.io.stdout(text);
      return true;
    }
    return new Promise<boolean>((resolve, reject) => {
      process.stdout.write(text, (error?: NodeJS.ErrnoException | null) => {
        if (error?.code === 'EPIPE') resolve(false);
        else if (error) reject(error);
        else resolve(true);
      });
    });
  }

  /** Progress and notes; never on stdout so `--json` stays parseable. */
  note(text: string, fields?: Record<string, unknown>): void {
    const suffix =
      fields === undefined || Object.keys(fields).length === 0 ? '' : ` ${JSON.stringify(fields)}`;
    this.io.stderr(`${text}${suffix}\n`);
  }

  error(err: CliError): void {
    if (this.json) {
      this.io.stderr(`${JSON.stringify({ error: err.toJSON() })}\n`);
      return;
    }
    this.io.stderr(`error (${err.code}): ${err.message}\n`);
    if (err.hint !== undefined) this.io.stderr(`hint: ${err.hint}\n`);
  }
}

/** `{a: {b: 1}, c: [1, 2]}` → `["a.b: 1", "c: 1, 2"]`. */
export function flatten(value: unknown, prefix = ''): string[] {
  if (Array.isArray(value)) {
    if (value.every((v) => typeof v !== 'object' || v === null)) {
      return [`${prefix || 'items'}: ${value.length === 0 ? '(none)' : value.join(', ')}`];
    }
    return value.flatMap((v, i) => flatten(v, prefix === '' ? `[${i}]` : `${prefix}[${i}]`));
  }
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return [`${prefix || 'result'}: {}`];
    return entries.flatMap(([k, v]) => flatten(v, prefix === '' ? k : `${prefix}.${k}`));
  }
  return [`${prefix || 'result'}: ${value === null ? 'null' : String(value)}`];
}

function record(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date)
  );
}

const preferredColumns = [
  'name',
  'id',
  'kind',
  'purpose',
  'type',
  'topic',
  'status',
  'count',
  'members',
  'description',
];

/** Bounded list summaries, with full identifiers so a row can be used in the next command. */
export function human(value: unknown, depth = 0): { lines: string[]; compact: boolean } {
  const indent = '  '.repeat(depth);
  const scalar = (v: unknown, key = ''): string =>
    v === null || v === undefined
      ? '—'
      : v instanceof Date
        ? v.toISOString()
        : /^(hint|hints|description|message|what_to_say|instructions|nextSteps?)$/i.test(key)
          ? cliText(String(v))
          : String(v);
  if (Array.isArray(value)) {
    if (value.length === 0) return { lines: [`${indent}(none)`], compact: false };
    if (value.every(record) && !value.some((row) => 'what_to_say' in row || 'hint' in row)) {
      const all = [...new Set(value.flatMap(Object.keys))];
      const simple = all.filter(
        (key) =>
          value.some((row) => row[key] !== undefined) &&
          value.every((row) => !record(row[key]) && !Array.isArray(row[key])),
      );
      const columns = [
        ...preferredColumns.filter((key) => simple.includes(key)),
        ...simple.filter((key) => !preferredColumns.includes(key)),
      ].slice(0, 6);
      if (columns.length > 0) {
        let compact = columns.length < all.length;
        const rows = value.map((row) =>
          columns.map((key) => {
            const text = scalar(row[key], key).replace(/\s+/g, ' ');
            // IDs, URLs and pagination tokens remain copyable in human output.
            if (text.length <= 48 || /id$|url|cursor|token/i.test(key)) return text;
            compact = true;
            return `${text.slice(0, 47)}…`;
          }),
        );
        const widths = columns.map((key, i) =>
          Math.max(key.length, ...rows.map((row) => row[i]?.length ?? 0)),
        );
        const line = (cells: string[]) =>
          indent +
          cells
            .map((cell, i) => cell.padEnd(widths[i] ?? 0))
            .join('  ')
            .trimEnd();
        return {
          lines: [line(columns), line(widths.map((width) => '─'.repeat(width))), ...rows.map(line)],
          compact,
        };
      }
    }
    const parts = value.map((item) => human(item, depth + 1));
    return {
      lines: parts.flatMap((part, i) => [`${indent}${i + 1}:`, ...part.lines]),
      compact: parts.some((p) => p.compact),
    };
  }
  if (record(value)) {
    let compact = false;
    const lines = Object.entries(value).flatMap(([key, item]) => {
      if (!record(item) && !Array.isArray(item)) {
        return scalar(item, key)
          .split('\n')
          .map((line, i) => `${indent}${i === 0 ? `${key}: ` : '  '}${line}`);
      }
      if (Array.isArray(item) && item.every((v) => !record(v) && !Array.isArray(v)))
        return [
          `${indent}${key}: ${item.length ? item.map((v) => scalar(v, key)).join(', ') : '(none)'}`,
        ];
      const part = human(item, depth + 1);
      compact ||= part.compact;
      return [`${indent}${key}:`, ...part.lines];
    });
    return { lines: lines.length ? lines : [`${indent}(none)`], compact };
  }
  return { lines: [`${indent}${scalar(value)}`], compact: false };
}
