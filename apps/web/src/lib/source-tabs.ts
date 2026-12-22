export const SOURCE_TABS = ['overview', 'runs', 'intake', 'settings'] as const;
export type SourceTab = (typeof SOURCE_TABS)[number];
