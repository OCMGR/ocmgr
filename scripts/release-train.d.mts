export interface TrainOptions {
  dryRun: boolean;
  retry: boolean;
  release: boolean;
  evidence: 'due' | 'now' | 'never';
  at: string[];
  maxWait: number;
  install?: boolean;
  uninstall?: boolean;
}
export function parseArgs(argv: string[]): TrainOptions;
export function decide(state: {
  candidate: string;
  deployed: string | null;
  deployedIsNewer?: boolean;
  pending?: { version: string; commit: string } | null;
  statuses: Map<string, string>;
  required: string[];
  retry: boolean;
}): {
  action: 'none' | 'release' | 'stop' | 'ci';
  why: string;
  publish: boolean;
  deploy: boolean;
};
export function launchdPlist(input: {
  node: string;
  script: string;
  workingDirectory: string;
  path: string;
  times: string[];
  log: string;
  remote?: string;
  image?: string;
  internal?: string;
}): string;
export const EVIDENCE_EVERY_DAYS: number;
export const TRAIN_WAIT_TIMEOUT: number;
export function evidenceDue(state: {
  mode: 'due' | 'now' | 'never';
  lastAttempt: Date | null;
  now: Date;
}): boolean;

export function pendingTargets(
  targets: string[],
  contextFor: (target: string) => string,
  statuses: Map<string, string>,
): string[];
export function runTrainCi(
  input: {
    host?: string | undefined;
    candidate: string;
    targets: string[];
    maxWait: number;
    attempt: string;
    required: string[];
    baseline?: Map<string, string>;
    baselineIds?: Map<string, number>;
  },
  deps: {
    remote?: typeof import('./ci-remote.mjs').runRemote;
    wait?: typeof waitForTrain;
    local: () => Promise<number> | number;
    log?: (message: string) => void;
  },
): Promise<number>;

export function waitForTrain(
  input: {
    host: string;
    candidate: string;
    attempt: string;
    required: string[];
    maxWait?: number;
    baseline?: Map<string, string>;
    baselineIds?: Map<string, number>;
  },
  deps?: {
    statuses?: () => StatusSnapshot | Promise<StatusSnapshot>;
    probe?: (
      host: string,
      sha: string,
      attempt: string,
    ) =>
      | import('./ci-remote.mjs').RemoteTrainState
      | null
      | Promise<import('./ci-remote.mjs').RemoteTrainState | null>;
    sleep?: (ms: number) => Promise<void>;
    log?: (message: string) => void;
    now?: () => number;
    notification?: (message: string) => void;
  },
): Promise<number>;

export interface StatusSnapshot {
  states: Map<string, string>;
  ids?: Map<string, number>;
}

export function schedule(
  options: Pick<TrainOptions, 'at' | 'install' | 'uninstall'>,
  dependencies?: { home?: string; platform?: NodeJS.Platform },
): number;
