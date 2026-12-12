import type { Server } from 'node:http';
import type { Socket } from 'node:net';

export type Lookup = (hostname: string) => Promise<string[]>;
export function createLookup(options?: {
  timeoutMs?: number;
  tries?: number;
  deadlineMs?: number;
  servers?: string[];
}): Lookup;
export const defaultLookup: Lookup;
export function isPublicIp(address: string): boolean;
export function isPublicHost(
  hostname: string,
  lookup: Lookup,
): Promise<{ ok: true; addresses: string[] } | { ok: false; dns: boolean; why: string }>;
export function parseAuthority(
  authority: string | undefined,
): { host: string; port: number } | null;
export function createEgressProxy(options?: {
  lookup?: Lookup;
  connect?: (address: string, port: number) => Socket;
  log?: (line: string) => void;
  connectTimeoutMs?: number;
  idleTimeoutMs?: number;
  /** Forwards open at once; one past it waits for a slot. Unbounded by default. */
  maxConnections?: number;
}): Server;
export function maxConnectionsFrom(
  env?: Record<string, string | undefined>,
  log?: (line: string) => void,
): number;
export type HealthWatch = {
  url: string;
  intervalMs: number;
  unhealthyMs: number;
  startupMs: number;
};
export function parseArgs(argv: string[]): {
  host: string;
  port: number;
  command: string[];
  health: HealthWatch | null;
};
export function watchHealth(
  options: Omit<HealthWatch, 'startupMs'> & {
    startupMs?: number;
    log?: (line: string) => void;
    onUnhealthy: () => void;
  },
): () => void;
export function main(argv?: string[], log?: (line: string) => void): void;
