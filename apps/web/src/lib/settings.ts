export const settingsSections = [
  { id: 'general', label: 'General', group: 'Workspace' },
  { id: 'members', label: 'Members', group: 'Workspace' },
  { id: 'access', label: 'Access', group: 'Workspace' },
  { id: 'security', label: 'Security', group: 'Workspace' },
  { id: 'agents', label: 'Agents & privacy', group: 'Workspace' },
  { id: 'matching', label: 'Matching', group: 'Workspace' },
  { id: 'enrichment', label: 'Enrichment', group: 'Workspace' },
  { id: 'billing', label: 'Billing', group: 'Workspace' },
  { id: 'routing', label: 'Routing', group: 'Delivery' },
  { id: 'destinations', label: 'Destinations', group: 'Delivery' },
] as const;

export function settingsSection(value: unknown) {
  return settingsSections.find((section) => section.id === value)?.id;
}
