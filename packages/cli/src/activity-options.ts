/** The selection shared by the feed, its export and busiest threads. */
const activityFilters = new Set([
  'segment',
  'actorTag',
  'tag',
  'excludeActivityTag',
  'isContribution',
  'firstContribution',
  'until',
  'member',
  'source',
  'type',
  'since',
  'team',
  'onlyTeam',
  'initiated',
  'organisation',
  'tone',
  'needsReply',
  'title',
]);

/** Commander also parses the parent feed's options on its subcommands. */
export function acceptsActivityOption(action: string, key: string): boolean {
  switch (action) {
    case 'export':
      return activityFilters.has(key);
    case 'threads':
      return activityFilters.has(key) || key === 'limit' || key === 'cursor';
    case 'summary':
      return key === 'member' || key === 'days' || key === 'until' || key === 'isContribution';
    default:
      // Tag and untag take explicit event IDs. Neither acts on a feed selection.
      return false;
  }
}
