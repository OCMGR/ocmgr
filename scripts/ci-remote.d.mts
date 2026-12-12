export const REMOTE_REPO: string;
export const REMOTE_RUNS: string;
export interface Load {
  busy: boolean;
  load: number;
  train?: boolean;
}
export function shq(word: string): string;
export function remoteArgs(args: string[], baseSha: string): string[];
export function chooseMachine(input: {
  local: Load;
  remote: Load | null;
  detach: boolean;
}): 'local' | 'remote';
export function loadOf(state: 'free' | 'held' | 'stale', queued: number): Load;
export function localLoad(): Load;
export function remoteLoad(
  host: string,
  run?: typeof import('node:child_process').spawnSync,
): Load | null;
export function remoteScript(input: { sha: string; args: string[]; machine: string }): string;
export function httpsUrl(url: string): string;
interface RemoteInput {
  host: string;
  sha: string;
  args: string[];
  base: string;
  detach: boolean;
}
export function prepareRemote(
  input: RemoteInput,
  run?: typeof import('node:child_process').spawnSync,
  deadline?: number,
): string | null;
export function startRemote(
  host: string,
  script: string,
  options: { tty: boolean; stdio: import('node:child_process').StdioOptions },
  start?: typeof import('node:child_process').spawn,
): import('node:child_process').ChildProcess;
export function runRemote(
  input: RemoteInput,
  deps?: {
    run?: typeof import('node:child_process').spawnSync;
    start?: typeof import('node:child_process').spawn;
  },
): Promise<number>;
