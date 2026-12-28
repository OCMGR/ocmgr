import { IMPACT_WEIGHTS } from '@ocmgr/core';
import { describe, expect, it } from 'vitest';
import {
  PASSIVE_EVENT_TYPES,
  QUESTION_EVENT_TYPES,
  SEEDED_ACTIVITY_TYPES,
  VOCABULARY_ACTIVITY_TYPES,
} from '../src/activity-types.js';
import { NON_CONTRIBUTION_TYPES } from '../src/analytics-contribution.js';

/**
 * What each connector writes as `activity_events.type`, and what kind of thing
 * it is. `question` starts a conversation somebody can answer; `contribution`
 * is the rest of what a person makes (a reply, a commit, an article); `passive`
 * is a reaction, a vote, a join or an account changing state; `event` and
 * `other` are neither started conversations nor reactions.
 *
 * Half the connectors namespace their types or name them after the vendor.
 * Those spellings must share the plain types' classification, so reactions
 * and channel memberships do not become conversations. A connector that adds
 * a type adds its row here, as `packages/core/test/impact.test.ts` does for
 * the impact weights.
 */
type Kind = 'question' | 'contribution' | 'passive' | 'event' | 'other';
const EMITTED: ReadonlyArray<readonly [source: string, type: string, kind: Kind]> = [
  ['slack', 'message', 'question'],
  ['slack', 'reaction', 'passive'],
  ['slack', 'join', 'passive'],
  ['slack', 'membership', 'passive'],
  ['slack', 'deactivated', 'passive'],
  ['discourse', 'topic_created', 'question'],
  ['discourse', 'post_created', 'contribution'],
  ['discourse', 'like', 'passive'],
  ['discourse', 'suspended', 'passive'],
  ['discourse', 'badge_granted', 'passive'],
  ['github', 'issue', 'question'],
  ['github', 'discussion', 'question'],
  ['github', 'pr', 'contribution'],
  ['github', 'comment', 'contribution'],
  ['github', 'commit', 'contribution'],
  ['github', 'star', 'passive'],
  ['github', 'fork', 'passive'],
  ['bettermode', 'bettermode.post.published', 'question'],
  ['bettermode', 'bettermode.reply.published', 'contribution'],
  ['bettermode', 'bettermode.reaction.added', 'passive'],
  ['bettermode', 'bettermode.reaction.removed', 'passive'],
  ['bettermode', 'bettermode.member.created', 'passive'],
  ['bettermode', 'bettermode.space_membership.created', 'passive'],
  ['bettermode', 'bettermode.space_membership.deleted', 'passive'],
  ['bevy', 'community_joined', 'passive'],
  ['bevy', 'community_account_deleted', 'passive'],
  ['bevy', 'chapter_joined', 'passive'],
  ['bevy', 'chapter_left', 'passive'],
  ['bevy', 'chapter_team_joined', 'passive'],
  ['bevy', 'event_registered', 'event'],
  ['bevy', 'event_attended', 'event'],
  ['bevy', 'event_registration_cancelled', 'event'],
  ['bevy', 'event_published', 'contribution'],
  // Circle's post is a thread root, but the same word is a Discourse reply.
  ['circle', 'post_created', 'contribution'],
  ['circle', 'comment_created', 'contribution'],
  ['circle', 'event_created', 'contribution'],
  ['circle', 'event_rsvp', 'event'],
  ['circle', 'circle.event_attended', 'passive'],
  ['circle', 'circle.quiz_passed', 'passive'],
  ['circle', 'circle.quiz_failed', 'passive'],
  ['circle', 'circle.quiz_taken', 'passive'],
  ['dev', 'article', 'contribution'],
  ['dev', 'comment', 'contribution'],
  ['discord', 'thread_created', 'question'],
  ['discord', 'message', 'question'],
  ['discord', 'joined', 'passive'],
  ['flarum', 'discussion_created', 'question'],
  ['flarum', 'post_created', 'contribution'],
  ['flarum', 'member_joined', 'passive'],
  ['gainsight-cc', 'gainsight-cc.question.created', 'question'],
  ['gainsight-cc', 'gainsight-cc.conversation.created', 'question'],
  ['gainsight-cc', 'gainsight-cc.idea.created', 'contribution'],
  ['gainsight-cc', 'gainsight-cc.article.created', 'contribution'],
  ['gainsight-cc', 'gainsight-cc.productUpdate.created', 'contribution'],
  ['gainsight-cc', 'gainsight-cc.reply.created', 'contribution'],
  ['gainsight-cc', 'gainsight-cc.answer.created', 'contribution'],
  ['gainsight-cc', 'gainsight-cc.answer.accepted', 'contribution'],
  ['gainsight-cc', 'badge_granted', 'passive'],
  ['generic', 'starred', 'passive'],
  ['generic', 'tightknit.event_registered', 'passive'],
  ['generic', 'tightknit.event_unregistered', 'passive'],
  ['generic', 'tightknit.award_given', 'passive'],
  ['generic', 'tightknit.milestone_completed', 'passive'],
  ['generic', 'tightknit.journey_completed', 'passive'],
  ['gradual', 'gradual.forum_post_created', 'question'],
  ['gradual', 'gradual.forum_comment_created', 'contribution'],
  ['gradual', 'gradual.forum_post_upvoted', 'passive'],
  ['gradual', 'gradual.forum_post_downvoted', 'passive'],
  ['gradual', 'gradual.forum_comment_upvoted', 'passive'],
  ['gradual', 'gradual.user_signed_up', 'passive'],
  ['gradual', 'gradual.user_first_login', 'passive'],
  ['gradual', 'gradual.user_onboarded', 'passive'],
  ['gradual', 'gradual.user_activated', 'passive'],
  ['gradual', 'gradual.user_approval_changed', 'passive'],
  ['gradual', 'gradual.user_profile_updated', 'passive'],
  ['gradual', 'gradual.user_type_changed', 'passive'],
  ['gradual', 'gradual.waitlist_joined', 'passive'],
  ['gradual', 'gradual.club_joined', 'passive'],
  ['gradual', 'gradual.club_left', 'passive'],
  ['gradual', 'gradual.space_joined', 'passive'],
  ['gradual', 'gradual.space_removed', 'passive'],
  ['gradual', 'gradual.event_registered', 'event'],
  ['gradual', 'gradual.event_registration_cancelled', 'event'],
  ['gradual', 'gradual.event_attended', 'event'],
  ['gradual', 'gradual.event_checked_in', 'event'],
  ['gradual', 'gradual.event_unchecked_in', 'event'],
  ['gradual', 'gradual.club_application_submitted', 'other'],
  ['gradual', 'gradual.reward_redeemed', 'other'],
  ['gradual', 'gradual.course_enrolled', 'other'],
  ['gradual', 'gradual.course_completed', 'other'],
  ['gradual', 'gradual.course_enrollment_terminated', 'other'],
  ['gradual', 'gradual.certificate_issued', 'other'],
  ['gradual', 'gradual.certificate_revoked', 'other'],
  ['luma', 'event_registered', 'event'],
  ['luma', 'event_attended', 'event'],
  ['luma', 'event_registration_cancelled', 'event'],
  ['meetup', 'event_hosted', 'contribution'],
  ['meetup', 'rsvp', 'event'],
  ['stackoverflow', 'question', 'question'],
  ['stackoverflow', 'answer', 'contribution'],
  ['vanilla', 'vanilla.discussion.created', 'question'],
  ['vanilla', 'vanilla.comment.created', 'contribution'],
  ['vanilla', 'vanilla.reaction.added', 'passive'],
  ['vanilla', 'vanilla.member.joined', 'passive'],
  ['verint', 'discussion_created', 'question'],
  ['verint', 'reply_created', 'contribution'],
  ['verint', 'member_joined', 'passive'],
  ['piece:calendly', 'event_registered', 'event'],
  ['piece:calendly', 'event_registration_cancelled', 'event'],
  ['piece:zoom', 'event_attended', 'event'],
  ['piece:zoom', 'session_attended', 'event'],
  ['piece:typeform', 'form_submitted', 'other'],
  ['piece:youtube', 'comment', 'contribution'],
  ['piece:reddit', 'post', 'contribution'],
];

describe('activity type classification', () => {
  // API-signal ids pass through the generic compatibility source. They are
  // seeded vocabulary, not a separate connector kind in the UI's inventory.
  it.each([
    'created_account',
    'joined_community',
    'left_community',
    'logged_in',
    'completed_onboarding',
  ])('treats the seeded Common Room %s event as passive', (type) => {
    expect(SEEDED_ACTIVITY_TYPES.map((event) => event.id)).toContain(type);
    expect(PASSIVE_EVENT_TYPES.has(type)).toBe(true);
    expect(QUESTION_EVENT_TYPES.has(type)).toBe(false);
    expect(IMPACT_WEIGHTS[type] ?? 0).toBe(0);
  });

  it.each(EMITTED.filter(([, , kind]) => kind === 'question'))(
    '%s’s %s can wait for an answer and is something the member started',
    (_source, type) => {
      expect(QUESTION_EVENT_TYPES.has(type)).toBe(true);
      expect(PASSIVE_EVENT_TYPES.has(type)).toBe(false);
      expect(IMPACT_WEIGHTS[type] ?? 0).toBeGreaterThan(0);
    },
  );

  it.each(EMITTED.filter(([, , kind]) => kind === 'passive'))(
    '%s’s %s is passive, never a question, and weighs nothing',
    (_source, type) => {
      expect(PASSIVE_EVENT_TYPES.has(type)).toBe(true);
      expect(QUESTION_EVENT_TYPES.has(type)).toBe(false);
      expect(IMPACT_WEIGHTS[type] ?? 0).toBe(0);
    },
  );

  it.each(EMITTED.filter(([, , kind]) => kind !== 'question' && kind !== 'passive'))(
    '%s’s %s is neither a question nor passive',
    (_source, type) => {
      expect(QUESTION_EVENT_TYPES.has(type)).toBe(false);
      expect(PASSIVE_EVENT_TYPES.has(type)).toBe(false);
    },
  );

  it('agrees with the impact weights: nothing that counts as a contribution is passive', () => {
    const weighted = Object.entries(IMPACT_WEIGHTS)
      .filter(([, weight]) => weight > 0)
      .map(([type]) => type);
    expect(weighted.filter((type) => PASSIVE_EVENT_TYPES.has(type))).toEqual([]);
    expect([...PASSIVE_EVENT_TYPES].filter((type) => (IMPACT_WEIGHTS[type] ?? 0) > 0)).toEqual([]);
  });

  it('lists no type in both sets, and only connector, seeded, lifecycle or fixture types', () => {
    expect([...QUESTION_EVENT_TYPES].filter((t) => PASSIVE_EVENT_TYPES.has(t))).toEqual([]);
    const emitted = new Set([
      ...EMITTED.map(([, type]) => type),
      ...SEEDED_ACTIVITY_TYPES.map((type) => type.id),
      ...NON_CONTRIBUTION_TYPES,
    ]);
    // `topic` is the synthetic fixtures' forum root; `watch` and `deleted`
    // retain compatibility with legacy activity.
    const extra = new Set(['topic', 'watch', 'deleted']);
    for (const type of [...QUESTION_EVENT_TYPES, ...PASSIVE_EVENT_TYPES])
      expect(emitted.has(type) || extra.has(type), type).toBe(true);
  });

  it('keeps every emitted type in the vocabulary erasure retains', () => {
    // A type missing here is re-keyed on erasure, and a missing thread root
    // stops recognising an erased person's conversation.
    const missing = EMITTED.map(([, type]) => type).filter(
      (type) => !VOCABULARY_ACTIVITY_TYPES.has(type),
    );
    expect(missing).toEqual([]);
    for (const type of ['issue_opened', 'pull_request', 'pr', 'post', 'created_post'])
      expect(VOCABULARY_ACTIVITY_TYPES.has(type), type).toBe(true);
    expect([...VOCABULARY_ACTIVITY_TYPES].filter((type) => type.startsWith('erased:'))).toEqual([]);
  });
});

it('uses the database spelling of UUIDs for Tightknit replay keys', async () => {
  const { tightknitMilestones } = await import('../src/recorded-milestones.js');
  const ws = 'ABCD1234-ABCD-4ABC-8ABC-ABCDEF123456';
  const page = {
    journeyProgress: [
      {
        journeyId: 'jour_Mixed1234567',
        externalId: 'prof_Mixed1234567',
        at: '2026-01-01T00:00:00Z',
      },
    ],
  };
  expect(tightknitMilestones(ws, ws.toLowerCase(), page)[0]?.externalId).toBe(
    tightknitMilestones(ws.toLowerCase(), ws.toLowerCase(), page)[0]?.externalId,
  );
});
