export const SECTIONS: string[];
export const LABELS: Record<string, string>;
export const BREAKING: string;
export const SKIP: string;
export interface Entry {
  number: number;
  title: string;
  section: string;
  breaking: boolean;
  notes: string | null;
}
export function parseVersion(text: string): [number, number, number];
export function compareVersions(a: string, b: string): number;
export function nextVersion(current: string | null | undefined, entries: Entry[]): string;
export function breakingNotes(body: string | null | undefined): string | null;
export function entryFor(pr: {
  number: number;
  title: string;
  labels: string[];
  body?: string;
}): Entry | null;
export function renderSection(input: {
  version: string;
  date: string;
  entries: Entry[];
  repo?: string;
  intro?: string;
}): string;
export function latestVersion(changelog: string | null | undefined): string | null;
export function sectionBody(changelog: string, version: string): string | null;
export function insertSection(
  changelog: string,
  section: string,
  options: { version: string; previous?: string | null; repo?: string },
): string;
export function remoteTag(version: string, cwd?: string): string | null;
export function pendingRelease(options?: {
  cwd?: string;
  ref?: string;
}): { version: string; commit: string } | null;
export function imageTags(image: string, version: string): string[];
export function parseArgs(argv: string[]): {
  command: 'prepare' | 'publish';
  dryRun: boolean;
  image?: string;
  commit?: string;
  version?: string;
};
/** Contexts of RELEASE_TARGETS whose latest status is not success. */
export function missingReleaseStatuses(
  statuses: Map<string, string>,
  options?: { liveSuites?: boolean },
): Promise<string[]>;
export function requiredStatuses(
  sha: string,
  cwd: string,
  run?: (cmd: string, args: string[], options: { cwd: string }) => string,
): Map<string, string>;
/** Whether the candidate or its ancestors carry the live suites. */
export function hasLiveSuites(sha: string, cwd: string): boolean;
