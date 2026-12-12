export const TABS = ['overview', 'activity', 'accounts', 'history'] as const;

export type Tab = (typeof TABS)[number];
