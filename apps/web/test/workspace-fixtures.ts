/** Shared screenshot/test family. Events sum to W4's 183,514. */
export const EXTRA_WORKSPACES = [
  { id: 'ws-1', name: 'Lattice Community', slug: 'lattice', role: 'owner' as const },
  { id: 'ws-2', name: 'Orbit Refugees', slug: 'orbit', role: 'owner' as const },
  { id: 'ws-3', name: 'Developer Community', slug: 'developers', role: 'owner' as const },
];

export function familyUsage(currentId: string | null, workspaces = EXTRA_WORKSPACES) {
  const counts = [
    [120_000, 20_000],
    [30_000, 10_000],
    [3_000, 514],
  ];
  const rows = workspaces
    .map((workspace, index) => ({
      id: workspace.id,
      name: workspace.name,
      holdsPlan: workspace.id === 'ws-1',
      current: workspace.id === currentId,
      eventsIn: counts[index]?.[0] ?? 0,
      eventsOut: counts[index]?.[1] ?? 0,
    }))
    .sort((a, b) => Number(b.holdsPlan) - Number(a.holdsPlan) || a.name.localeCompare(b.name));
  return {
    billingWorkspaceId: 'ws-1',
    billingWorkspaceName: 'Lattice Community',
    workspaces: rows,
    eventsIn: rows.reduce((sum, workspace) => sum + workspace.eventsIn, 0),
    eventsOut: rows.reduce((sum, workspace) => sum + workspace.eventsOut, 0),
  };
}
