import type { EventEmitter } from 'node:events';
import { DrainSeconds } from './doctor/env.js';

export function drainSeconds(env: NodeJS.ProcessEnv, interactive: boolean): number {
  return DrainSeconds.parse(env.OCMGR_DRAIN_SECONDS ?? (interactive ? '0' : undefined));
}

/** Keep the listener alive while the proxy withdraws us; a second signal skips the wait. */
export function waitForDrain(options: {
  signals: Pick<EventEmitter, 'on' | 'off'>;
  readiness: { draining: boolean };
  drainMs: number;
  beginStop: () => void;
  log: (signal: string) => void;
}): Promise<void> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      clearTimeout(timer);
      options.signals.off('SIGINT', onInterrupt);
      options.signals.off('SIGTERM', onTerminate);
      resolve();
    };
    const stop = (signal: string) => {
      if (options.readiness.draining) return finish();
      options.readiness.draining = true;
      options.beginStop();
      options.log(signal);
      if (options.drainMs === 0) finish();
      else timer = setTimeout(finish, options.drainMs);
    };
    const onInterrupt = () => stop('SIGINT');
    const onTerminate = () => stop('SIGTERM');
    options.signals.on('SIGINT', onInterrupt);
    options.signals.on('SIGTERM', onTerminate);
  });
}
