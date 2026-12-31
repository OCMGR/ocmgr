/**
 * Codes that mean "this will never work as configured".
 *
 * Retrying any of them wastes an hour and ends in a dead letter whose message
 * is the last, least informative attempt. The delivery is marked `skipped` with
 * the code on it instead, which is a sentence somebody can act on.
 */
export const PERMANENT_CODES: ReadonlySet<string> = new Set([
  'missing_scope',
  'not_authed',
  'invalid_auth',
  'account_inactive',
  'token_revoked',
  'channel_not_found',
  'is_archived',
  'not_in_channel',
  'restricted_action',
  'msg_too_long',
  'invalid_blocks',
  'invalid_blocks_format',
  'org_login_required',
  'ekm_access_denied',
  /*
   * The DM class. `conversations.open` fails differently from a channel post:
   * there is no channel to be invited to and no scope to add that would make
   * "this person is deactivated" work. Each of these is a rule pointed at
   * somebody it cannot reach, which is a sentence for the row rather than six
   * attempts over an hour.
   */
  'cannot_dm_bot',
  // The mirror of `cannot_dm_bot`, which Slack returns from the *post* rather
  // than the open on some surfaces. Same condition, same answer: the rule names
  // an app, and no retry turns one into a person.
  'is_bot',
  'user_not_found',
  'users_not_found',
  'user_disabled',
  'user_not_visible',
  'not_allowed_token_type',
  'method_not_supported_for_channel_type',
]);

// Error fields also reach verification results and logs. Keep provider prose
// out of those surfaces while preserving every code used for routing or reads.
export const SLACK_ERROR_CODES: ReadonlySet<string> = new Set([
  ...PERMANENT_CODES,
  'fatal_error',
  'internal_error',
  'invalid_arguments',
  'invalid_cursor',
  'no_permission',
  'ratelimited',
  'service_unavailable',
  'thread_not_found',
  'unknown_method',
]);
