export const DOCS_BASE = 'https://ocmgr.com/docs';

/** Site pages, never repository docs/*.md paths. */
export type DocsPage =
  | 'activity'
  | 'activity/presence'
  | 'admin/workspace'
  | 'getting-started/concepts'
  | 'members'
  | 'members/matching'
  | 'members/organisations'
  | 'members/profiles'
  | 'members/review'
  | 'reports/defaults'
  | 'reports/home'
  | 'routing'
  | 'routing/member-card'
  | 'routing/notify-me'
  | 'routing/send-to-agent'
  | 'segments'
  | 'segments/filters'
  | 'sinks'
  | 'sinks/crm-and-warehouse'
  | 'sinks/organisations'
  | 'sources'
  | 'sources/connect'
  | 'sources/csv'
  | 'sources/enrichment'
  | 'sources/slack'
  | 'events/claude-routine'
  | 'events/destinations'
  | 'self-hosting/profiles'
  | 'agents/mcp'
  | 'agents/mcp-events'
  | 'agents/rest'
  | (string & {});

export function docsUrl(page: DocsPage, anchor?: string): string {
  return `${DOCS_BASE}/${page}${anchor ? `#${anchor}` : ''}`;
}

/**
 * The docs page for a kind, on the end-user docs site (ocmgr.com/docs). Every
 * kind with a page of its own maps to it; anything else lands on the sources
 * index, which lists every kind and what it needs.
 */
export const GUIDE_PAGES: Readonly<Record<string, string>> = {
  slack: docsUrl('sources/slack', 'connect-the-slack-app'),
  'slack-workflows': docsUrl('sources/slack-workflows', 'connect-slack-workflows'),
  teams: docsUrl('routing/teams', 'connect-the-team'),
  'slack-export': docsUrl('sources/slack', 'add-an-export-for-history'),
  github: docsUrl('sources/github', 'connect-the-github-app'),
  discourse: docsUrl('sources/discourse', 'connect-discourse'),
  discord: docsUrl('sources/discord', 'connect-discord'),
  dev: docsUrl('sources/dev', 'connect-dev'),
  stackoverflow: docsUrl('sources/stack-overflow', 'connect-stack-overflow'),
  meetup: docsUrl('sources/meetup', 'connect-meetup'),
  luma: docsUrl('sources/luma', 'connect-luma'),
  vanilla: docsUrl('sources/vanilla', 'connect-vanilla'),
  bevy: docsUrl('sources/bevy', 'connect-bevy'),
  'gainsight-cc': docsUrl('sources/gainsight', 'connect-gainsight-communities'),
  gradual: docsUrl('sources/gradual', 'connect-gradual'),
  bettermode: docsUrl('sources/bettermode', 'connect-bettermode'),
  circle: docsUrl('sources/circle', 'connect-circle'),
  flarum: docsUrl('sources/flarum', 'connect-flarum'),
  verint: docsUrl('sources/verint', 'connect-verint'),
  'piece:hubspot': docsUrl('sources/hubspot', 'connect-hubspot'),
  'piece:reddit': docsUrl('sources/reddit', 'connect-reddit'),
  'piece:posthog': docsUrl('sources/posthog', 'connect-posthog'),
  'piece:zoom': docsUrl('sources/zoom', 'connect-zoom'),
  'piece:calendly': docsUrl('sources/calendly', 'connect-calendly'),
  'piece:youtube': docsUrl('sources/youtube', 'connect-youtube'),
  'piece:typeform': docsUrl('sources/typeform', 'connect-typeform'),
  csv: docsUrl('sources/csv', 'connect-a-csv-source'),
  generic: docsUrl('sources/webhooks', 'connect-a-webhook-source'),
  enrichment: docsUrl('sources/enrichment'),
  commonroom: docsUrl('getting-started/from-common-room'),
  'commonroom-compat': docsUrl('agents/common-room-api'),
  tightknit: docsUrl('sources/tightknit', 'connect-tightknit'),
  'piece:salesforce': docsUrl('sinks/crm-and-warehouse'),
  'piece:snowflake': docsUrl('sinks/crm-and-warehouse', 'snowflake-tables-and-permission-checks'),
  bigquery: docsUrl('sinks/crm-and-warehouse', 'bigquery'),
  amplitude: docsUrl('sinks/analytics', 'add-the-connection'),
  segment: docsUrl('sinks/analytics', 'add-the-connection'),
  mixpanel: docsUrl('sinks/analytics', 'add-the-connection'),
  'posthog-analytics': docsUrl('sinks/analytics', 'add-the-connection'),
  'piece:postgres': docsUrl('sinks/crm-and-warehouse'),
  'piece:s3': docsUrl('sinks/crm-and-warehouse'),
  'piece:google-sheets': docsUrl('sinks/crm-and-warehouse'),
};

export function setupGuideUrl(kind: string): string {
  const guide = GUIDE_PAGES[kind];
  return typeof guide === 'string' ? guide : docsUrl('sources');
}
