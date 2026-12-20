export const LIVE_TESTS: readonly string[];
export const LIVE_TRIGGERS: readonly string[];
export function touchesLive(changedPaths: readonly string[]): string | null;
type Key = 'DATUM_HERMES_PYTHON' | 'DATUM_OPENCLAW' | 'DATUM_IRC_PLUGIN';
type Values = Partial<Record<Key, string>>;
export function liveHostEnv(options?: { env?: NodeJS.ProcessEnv; home?: string }): {
  values: Values;
  source: string;
  missing: Key[];
};
export function checkLivePrereqs(options: {
  values: Values;
  exists?: (path: string) => boolean;
  run?: (cmd: string, args: string[], options: { stdio: 'ignore' }) => { status: number | null };
}): string[];
export function outpostImage(): string;
