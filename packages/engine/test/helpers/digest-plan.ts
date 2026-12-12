/** The subset of EXPLAIN (VERBOSE, FORMAT JSON) used by the digest plan checks. */
export type DigestPlan = {
  'Node Type': string;
  'Parent Relationship'?: string;
  'Subplan Name'?: string;
  Output?: string[];
  'Plan Rows'?: number;
  'Index Name'?: string;
  'Index Cond'?: string;
  'Scan Direction'?: string;
  Plans?: DigestPlan[];
};

const nodes = (plan: DigestPlan): DigestPlan[] => [plan, ...(plan.Plans ?? []).flatMap(nodes)];

/** Only last_event_at is a scalar InitPlan returning one bare occurred_at column.
 * Earlier-account LIMITs return a constant, and thread probes are correlated
 * SubPlans. Match the output instead of relying on unstable InitPlan numbers.
 */
export function lastEventLimits(plan: DigestPlan): DigestPlan[] {
  return nodes(plan).filter(
    (node) =>
      node['Node Type'] === 'Limit' &&
      node['Parent Relationship'] === 'InitPlan' &&
      node['Plan Rows'] === 1 &&
      node.Output?.length === 1 &&
      /^(?:\w+\.)?occurred_at$/.test(node.Output[0] ?? ''),
  );
}

/** Follow the rows feeding the Limit, stopping at the ordered activity scan.
 * SubPlan/InitPlan children evaluate filters; their Sorts do not order its rows.
 */
export function isOrderedLatestSeek(limit: DigestPlan): boolean {
  const ordered = (node: DigestPlan): boolean => {
    if (node['Node Type'] === 'Sort' || node['Node Type'] === 'Incremental Sort') return false;
    if (['Index Scan', 'Index Only Scan'].includes(node['Node Type'])) {
      // Both time indexes start with workspace_id. A post-scan filter is not a seek.
      if (!/\bworkspace_id\s*=/.test(node['Index Cond'] ?? '')) return false;
      return (
        (node['Index Name'] === 'activity_events_occurred_idx' &&
          node['Scan Direction'] === 'Forward') ||
        (node['Index Name'] === 'activity_events_oldest_idx' &&
          node['Scan Direction'] === 'Backward')
      );
    }
    const inputs = (node.Plans ?? []).filter(
      (child) => !['SubPlan', 'InitPlan'].includes(child['Parent Relationship'] ?? ''),
    );
    // Only order-preserving unary wrappers may sit between Limit and scan.
    return (
      ['Limit', 'Result', 'Subquery Scan'].includes(node['Node Type']) &&
      inputs.length === 1 &&
      inputs.every(ordered)
    );
  };
  return limit['Node Type'] === 'Limit' && ordered(limit);
}
