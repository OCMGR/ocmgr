/** One clock read per phase boundary, never per identity/pair. Repeated phases
 * (key repair or ownership reload) accumulate into the same pass timings. */
export const MATCH_PHASES = [
  'matcher_lock_wait',
  'scoped_load',
  'candidate_scoring',
  'member_locking',
  'auto_link',
  'review_items',
  'judgment_pairs',
  'outbound_events',
] as const;
export type MatchPhase = (typeof MATCH_PHASES)[number];
export type MatchTiming = Record<MatchPhase, number>;

export class MatchTimer {
  private current: MatchPhase = 'matcher_lock_wait';
  private started: number;
  private readonly elapsed = Object.fromEntries(MATCH_PHASES.map((p) => [p, 0])) as MatchTiming;

  constructor(private readonly clock = () => performance.now()) {
    this.started = clock();
  }

  phase(next: MatchPhase): void {
    const now = this.clock();
    this.elapsed[this.current] += now - this.started;
    this.started = now;
    this.current = next;
  }

  finish(): MatchTiming {
    this.phase(this.current);
    return { ...this.elapsed };
  }
}
