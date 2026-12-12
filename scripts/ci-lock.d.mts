export interface LockOwner {
  pid: number;
  token: string;
  started?: string;
  sha?: string;
  targets?: string[];
  cwd?: string;
  step?: number | null;
  priority?: 'train' | 'run';
}
export type LockState =
  | { state: 'free'; owner: null }
  | { state: 'held'; owner: LockOwner | null }
  | { state: 'stale'; owner: LockOwner };
export function lockPath(): string;
export function readOwner(lock?: string): LockOwner | null;
export function lockState(lock?: string): LockState;
export function describeOwner(owner: LockOwner | null): string;
export function acquire(
  info?: Partial<LockOwner>,
  lock?: string,
):
  | {
      ok: true;
      reclaimed: LockOwner | null;
      record: LockOwner;
      update(patch: Partial<LockOwner>): void;
      release(): void;
    }
  | ({ ok: false } & LockState);
export interface Ticket {
  name: string;
  priority: number;
  release(): void;
}
export interface QueuedRun extends Partial<LockOwner> {
  name: string;
  pid: number;
  priority: number;
  queued?: string;
}
export const PRIORITY: { train: 0; run: 1 };
export function queuePath(lock?: string): string;
export function takeTicket(info?: Partial<LockOwner>, priority?: number, lock?: string): Ticket;
export function queue(lock?: string): QueuedRun[];
export function ahead(ticket: string | null, priority?: number, lock?: string): QueuedRun[];

export function trainActive(lock?: string): boolean;
