/** Names for chart pickers. Never interpolate a free-form activity type, a
 * connection name or a payload value into a vendor's event/property catalogue. */
import { RECORDED_MILESTONE_TYPES } from '@ocmgr/core';
import {
  PASSIVE_EVENT_TYPES,
  QUESTION_EVENT_TYPES,
  VOCABULARY_ACTIVITY_TYPES,
} from '../activity-types.js';
import { NON_CONTRIBUTION_TYPES } from '../analytics-contribution.js';

const lifecycle = new Set<string>(NON_CONTRIBUTION_TYPES);
const recorded = new Set<string>(RECORDED_MILESTONE_TYPES);
const sources = new Map(
  Object.entries({
    self: 'Manual',
    generic: 'Generic',
    csv: 'CSV',
    github: 'GitHub',
    slack: 'Slack',
    discourse: 'Discourse',
    vanilla: 'Vanilla',
    bevy: 'Bevy',
    'gainsight-cc': 'Gainsight Customer Communities',
    gradual: 'Gradual',
    bettermode: 'Bettermode',
    circle: 'Circle',
    flarum: 'Flarum',
    verint: 'Verint',
    dev: 'DEV',
    stackoverflow: 'Stack Overflow',
    meetup: 'Meetup',
    luma: 'Luma',
    discord: 'Discord',
    enrichment: 'Enrichment',
    'piece:youtube': 'YouTube',
    'piece:zoom': 'Zoom',
    'piece:calendly': 'Calendly',
    'piece:typeform': 'Typeform',
    'piece:reddit': 'Reddit',
    'piece:posthog': 'PostHog',
    'piece:hubspot': 'HubSpot',
    commonroom: 'Common Room',
    tightknit: 'Tightknit',
    'slack-workflows': 'Slack Workflows',
    teams: 'Microsoft Teams',
  }),
);

// Many connectors already use object_action or source.object.action. Resolve
// short forms and equivalents here so one chart can compare multiple sources.
const actions = new Map(
  Object.entries({
    message: 'Message Sent',
    'vanilla.comment.created': 'Comment Posted',
    'gainsight-cc.reply.created': 'Reply Posted',
    'gainsight-cc.answer.created': 'Answer Posted',
    'gainsight-cc.question.created': 'Question Asked',
    'gainsight-cc.article.created': 'Article Published',
    'bettermode.post.published': 'Post Created',
    'bettermode.member.created': 'Member Joined',
    'gradual.forum_post_created': 'Post Created',
    'gradual.forum_comment_created': 'Comment Posted',
    'gradual.user_onboarded': 'Onboarding Completed',
    'gradual.user_activated': 'Account Activated',
    community_account_deleted: 'Account Deleted',
    user_created: 'Account Created',
    'bettermode.reply.published': 'Reply Posted',
    'gradual.user_signed_up': 'Member Signed Up',
    community_joined: 'Member Joined',
    'gradual.user_first_login': 'First Login Completed',
    'gradual.event_unchecked_in': 'Event Check In Reversed',
    thread_reply: 'Thread Reply Posted',
    issue: 'Issue Opened',
    created_issue: 'Issue Opened',
    'github.issue_opened': 'Issue Opened',
    pr: 'Pull Request Opened',
    pull_request: 'Pull Request Opened',
    commit: 'Commit Authored',
    review: 'Review Submitted',
    release: 'Release Published',
    star: 'Repository Starred',
    fork: 'Repository Forked',
    watch: 'Repository Watched',
    starred: 'Item Starred',
    reaction: 'Reaction Added',
    like: 'Like Added',
    discussion: 'Discussion Created',
    topic: 'Topic Created',
    article: 'Article Published',
    'dev.article_published': 'Article Published',
    'stackoverflow.answer_posted': 'Answer Posted',
    question: 'Question Asked',
    answer: 'Answer Posted',
    accepted_answer: 'Answer Accepted',
    comment: 'Comment Posted',
    comment_created: 'Comment Posted',
    reply: 'Reply Posted',
    replied: 'Reply Posted',
    reply_created: 'Reply Posted',
    post: 'Post Created',
    created_post: 'Post Created',
    join: 'Channel Joined',
    membership: 'Channel Membership Observed',
    joined: 'Member Joined',
    joined_community: 'Member Joined',
    left_community: 'Member Left',
    activated: 'Account Activated',
    deactivated: 'Account Deactivated',
    suspended: 'Account Suspended',
    signed_in: 'Member Signed In',
    logged_in: 'Member Signed In',
    signed_up: 'Member Signed Up',
    created_account: 'Account Created',
    completed_onboarding: 'Onboarding Completed',
    completed_training: 'Training Completed',
    started_training: 'Training Started',
    viewed_page: 'Page Viewed',
    invited_user: 'User Invited',
    made_purchase: 'Purchase Made',
    opened_email: 'Email Opened',
    reported_bug: 'Bug Reported',
    started_trial: 'Trial Started',
    attended_event: 'Event Attended',
    registered_for_event: 'Event Registered',
    rsvp: 'Event RSVP Submitted',
    event_rsvp: 'Event RSVP Submitted',
    session_attended: 'Session Attended',
    api_activity: 'API Activity Recorded',
    talk: 'Talk Given',
    presence: 'Presence Recorded',
    mentioned: 'Member Mentioned',
    upgraded: 'Plan Upgraded',
    churned: 'Customer Churned',
    downloaded: 'File Downloaded',
    closed_won: 'Deal Won',
    deleted: 'Item Deleted',
  }),
);

function actionName(type: string, source: string): string {
  if (type === 'post_created' && (source === 'discourse' || source === 'flarum'))
    return 'Reply Posted';
  const action = actions.get(type);
  if (action) return action;
  if (!VOCABULARY_ACTIVITY_TYPES.has(type)) return 'Other Activity Recorded';
  return type
    .replace(/^[^.]+\./, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[._-]/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function category(type: string, action: string): string {
  if (type.startsWith('tightknit.event_') || type === 'circle.event_attended') return 'Event';
  if (type === 'badge_granted' || recorded.has(type)) return 'Learning';
  if (lifecycle.has(type)) return 'Membership and Account';
  if (PASSIVE_EVENT_TYPES.has(type) && type !== 'deleted') return 'Reaction';
  if (/^(Event|Session) /.test(action)) return 'Event';
  if (/^(Pull Request|Issue|Commit|Review|Release|Package) /.test(action)) return 'Development';
  if (
    /^(Message|Thread|Topic|Discussion|Conversation|Question|Answer|Comment|Reply|Forum|Post) /.test(
      action,
    )
  )
    return 'Conversation';
  if (/^(Article|Idea|Product Update|Talk) /.test(action)) return 'Content';
  if (/^(Training|Course|Certificate) /.test(action)) return 'Learning';
  return 'Other';
}

const snake = (name: string) => name.toLowerCase().replaceAll(' ', '_');

export function descriptiveEvent(
  adapter: string,
  action: string,
  dimensions: Record<string, unknown>,
) {
  const properties: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(dimensions)) {
    if (value === undefined) continue;
    const label = `Community ${key}`;
    properties[adapter === 'segment' || adapter === 'posthog' ? snake(label) : label] = value;
  }
  return {
    name: adapter === 'posthog' ? snake(`Community ${action}`) : `Community: ${action}`,
    properties,
  };
}

/** What `outcome_experiment` returns: the same names as in the outcome webhooks. */
export type Experiment = {
  experiment_id: string;
  experiment_name: string;
  variation_id: string;
  variation_name: string;
  variation_workflow_id?: string;
};

const RESULTS = { met: 'Met', missed: 'Not Met', unknown: 'Unknown' } as const;

/**
 * Joining a group uses the event each vendor's own experiment report reads,
 * whatever the sink's name format. A result is an ordinary event to measure.
 */
export function testEvent(
  adapter: string,
  { variation_workflow_id: _workflow, ...experiment }: Experiment,
  sent: { result?: keyof typeof RESULTS; correction?: boolean; format?: 'descriptive' },
) {
  const { experiment_id: id, variation_id: variant } = experiment;
  // PostHog reads the variant from this property on every event.
  const flag = adapter === 'posthog' ? { [`$feature/${id}`]: variant } : {};
  if (sent.result) {
    const result = RESULTS[sent.result];
    const event =
      sent.format === 'descriptive'
        ? descriptiveEvent(adapter, 'Test Result Recorded', {
            'Test Result': result,
            'Is Correction': sent.correction === true,
          })
        : {
            name: 'Community: Test result',
            properties: { result, correction: sent.correction === true },
          };
    return { ...event, properties: { ...event.properties, ...experiment, ...flag } };
  }
  if (adapter === 'amplitude')
    return {
      name: '$exposure',
      // The outcome is the flag. Each of its versions is an experiment on it.
      properties: { ...experiment, flag_key: id.slice(0, 36), experiment_key: id, variant },
    };
  if (adapter === 'mixpanel')
    return {
      name: '$experiment_started',
      properties: {
        ...experiment,
        // Mixpanel joins on the name. Two tests can share one, so add the
        // start of the outcome's ID and its version.
        'Experiment name': `${experiment.experiment_name} (${id.slice(0, 8)}${id.slice(36)})`,
        'Variant name': variant,
      },
    };
  return {
    name: adapter === 'posthog' ? 'community_experiment_viewed' : 'Experiment Viewed',
    properties: { ...experiment, ...flag },
  };
}

// History supplies a #name reference, live events a plain channel_name.
export function channelLabel(name: unknown): string | undefined {
  return typeof name === 'string' && /^[\p{L}\p{N}_-]{1,100}$/u.test(name) ? `#${name}` : undefined;
}

export function descriptiveActivity(input: {
  adapter: string;
  source: string;
  connector: string | null | undefined;
  type: string;
  payload: Record<string, unknown>;
  tags: string[];
  ref: string | undefined;
  url: string | undefined;
  title: string | undefined;
  container: string | undefined;
}) {
  const { source, connector, type, payload, ref, container } = input;
  const action = actionName(type, source);
  // Piece identities are stored as generic. Only use known connector labels.
  const label = (connector && sources.get(connector)) || sources.get(source) || 'Other';
  const slack = source === 'slack';
  const discord = source === 'discord';
  // Discord thread names can be titles. Only use ordinary channel slugs.
  const channel =
    slack && ref?.startsWith('#')
      ? ref
      : slack || (discord && !payload.thread_id)
        ? channelLabel(payload.channel_name)
        : undefined;
  // A Discourse category slug does not prove that the category is public.
  // Use the structure of the conversation without forwarding its category.
  let reply: boolean | undefined;
  if (type === 'message') {
    if (slack) {
      const parent = payload.thread_ts;
      reply =
        typeof parent === 'string'
          ? parent.length > 0
          : typeof parent === 'number' && Number.isFinite(parent) && parent > 0;
    }
    if (discord) reply = typeof payload.reply_to_message_id === 'string';
  } else if (
    ['Reply Posted', 'Thread Reply Posted', 'Comment Posted', 'Answer Posted'].includes(action)
  ) {
    reply = true;
  } else if (QUESTION_EVENT_TYPES.has(type) || action === 'Post Created') {
    reply = false;
  }
  return descriptiveEvent(input.adapter, action, {
    Source: label,
    'Activity Category': category(type, action),
    'Is Contribution': !lifecycle.has(type),
    'Activity Tags': input.tags,
    Repository: source === 'github' ? container : undefined,
    Channel: channel,
    'Channel ID':
      (slack || discord) && container && `#${container}` !== channel && container !== channel
        ? container
        : undefined,
    Container: !slack && !discord && source !== 'github' ? container : undefined,
    'Is Reply': reply,
    Reference: ref !== channel ? ref : undefined,
    URL: input.url,
    Title: input.title,
  });
}
