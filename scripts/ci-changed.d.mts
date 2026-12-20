export interface WorkspacePackage {
  name: string;
  dir: string;
  deps: string[];
}
export interface PackageReferences {
  packages: Set<string>;
  repoFiles: Set<string>;
  text: string;
}
export interface Selection {
  full: boolean;
  reason: string;
  changed: string[];
  packages: string[];
  because?: Record<string, string>;
  projects: string[];
  zapier: boolean;
  live: boolean;
  liveBecause: string | null;
}
export const FULL_FILES: Set<string>;
export const FULL_PREFIXES: string[];
export const REPO_PACKAGE: string;
export function workspacePackages(root?: string): WorkspacePackage[];
export function packageReferences(
  packages: WorkspacePackage[],
  root?: string,
): Map<string, PackageReferences>;
export function namesRootPath(text: string, path: string): boolean;
export function select(input: {
  changed: string[];
  packages: WorkspacePackage[];
  projects: string[];
  references: Map<string, PackageReferences>;
}): Selection;
export function changedFiles(base?: string, root?: string): { mergeBase: string; files: string[] };
export function selectChanged(options?: {
  base?: string;
  root?: string;
}): Selection & { base: string; mergeBase: string };
