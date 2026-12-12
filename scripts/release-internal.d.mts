export function internalDirectory(publicRoot: string): string;
export function approvedInternal(dir: string, retained?: string): string;
export function runInternal(input: {
  publicRoot: string;
  internalDir: string;
  internalSha: string;
  args?: string[];
}): number;
export function forwardRelease(publicRoot: string, args?: string[]): number;
