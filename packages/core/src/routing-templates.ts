/** Starting points shared by Sources routing UI and automation surfaces. Supply the required destination and workspace references before saving. */
export const ROUTING_RULE_TEMPLATES = [
  {
    id: 'customer-issue',
    name: 'Customer org issue → #support',
    rule: { source: 'github', event_types: ['issue'], filter: { organisation_tags: ['customer'] } },
    requires: ['destination_connection_id', 'destination_channel_id'],
  },
  {
    id: 'champions-entered',
    name: 'Enters Champions → DM me',
    rule: { event_types: ['segment.entered'], filter: { segment: 'Champions' } },
    requires: ['destination_connection_id', 'destination_user_email'],
  },
  {
    id: 'unanswered-question',
    name: 'Unanswered question → #community-team',
    rule: { source: 'discourse', filter: { needs_reply: { after_hours: 24 } } },
    requires: ['destination_connection_id', 'destination_channel_id'],
  },
  {
    id: 'target-account',
    name: 'Target account active → #sales',
    rule: { filter: { organisation_tags: ['target'] } },
    requires: ['destination_connection_id', 'destination_channel_id'],
  },
] as const;
