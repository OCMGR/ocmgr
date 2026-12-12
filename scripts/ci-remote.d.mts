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
export function remoteScript(input: {
  sha: string;
  args: string[];
  machine: string;
  train?: boolean;
  maxWait?: number;
  attempt?: string;
}): string;
export function httpsUrl(url: string): string;
export function runRemote(
  input: {
    host: string;
    sha: string;
    args: string[];
    base: string;
    detach: boolean;
    train?: boolean;
    maxWait?: number;
    attempt?: string;
    startTimeout?: number;
  },
  deps?: {
    run?: typeof import('node:child_process').spawnSync;
    start?: typeof import('node:child_process').spawn;
  },
): Promise<number | null>;
export function waitForRemoteTrain(
  child: import('node:child_process').ChildProcessWithoutNullStreams,
  timeout: number,
): Promise<number | null>;

export interface RemoteTrainState {
  receipt: { phase: 'ready' | 'queued' | 'running' | 'finished'; code?: number } | null;
  active: boolean;
}
export function remoteTrainState(
  host: string,
  sha: string,
  attempt: string,
  run?: typeof import('node:child_process').spawnSync,
): RemoteTrainState | null;
