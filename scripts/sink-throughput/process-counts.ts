import type { spawn as Spawn, SpawnOptions } from 'node:child_process';

export interface PieceProcessCounts {
  measuring: boolean;
  starts: number;
  cpu: number[];
}

/** Instrument only real runner spawns; setup, installation and host CPU are excluded. */
export function measuredPieceSpawn(spawn: typeof Spawn, counts: PieceProcessCounts): typeof Spawn {
  return ((command: string, args: string[], options: SpawnOptions) => {
    if (!counts.measuring || !args.includes('--piece')) return spawn(command, args, options);
    // POSIX time measures the actual child (user + system CPU), not host wall
    // time. Preserve the runner's result/metrics FDs. A new process group lets
    // the host's kill terminate both time and its child on an abnormal run.
    const child = spawn('/usr/bin/time', ['-p', command, ...args], {
      ...options,
      detached: true,
      env: { ...options.env, LC_ALL: 'C' },
    });
    child.kill = (signal = 'SIGTERM') => {
      if (!child.pid) return false;
      try {
        process.kill(-child.pid, signal);
        return true;
      } catch {
        return false;
      }
    };
    let tail = '';
    child.on('spawn', () => {
      counts.starts++;
    });
    child.stderr?.on('data', (chunk) => {
      tail = (tail + String(chunk)).slice(-4096);
    });
    child.on('close', (code, signal) => {
      const user = /^user\s+([0-9.]+)\s*$/m.exec(tail)?.[1];
      const system = /^sys\s+([0-9.]+)\s*$/m.exec(tail)?.[1];
      counts.cpu.push(
        code === 0 && !signal && user && system ? Number(user) + Number(system) : NaN,
      );
    });
    return child;
  }) as typeof Spawn;
}
