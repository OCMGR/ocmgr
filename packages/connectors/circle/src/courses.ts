import {
  type ConnectorContext,
  compareInstants,
  preciseIsoTimestamp,
  type QuizResultSnapshot,
} from '@ocmgr/core';
import { CircleScopeRefusal, Page } from './client.js';
import type { CircleConfig } from './config.js';
import { CircleHeadless } from './headless.js';
import {
  identity,
  optionalId,
  optionalRow,
  optionalTimestamp,
  requireCommunity,
  row,
} from './parse.js';

type Ctx = ConnectorContext<CircleConfig>;
export class CircleCourses extends CircleHeadless {
  private readonly verifiedCourses = new Set<string>();
  async verifyCourse(courseId: string): Promise<void> {
    if (!this.ctx.config.courseIds.includes(courseId))
      throw new Error('Circle course is not selected.');
    const selected = row(await this.api.headlessGet(`spaces/${courseId}`, await this.access()));
    requireCommunity(this.ctx, selected.community_id, 'course-selection');
    if (optionalId(selected.id) !== courseId || selected.space_type !== 'course')
      throw new CircleScopeRefusal(
        'Selected Circle space is not the expected course.',
        'course-selection',
      );
    this.verifiedCourses.add(courseId);
  }

  async page(courseId: string, page: number) {
    if (!this.ctx.config.courseIds.includes(courseId))
      throw new Error('Circle course is not selected.');
    if (!Number.isInteger(page) || page < 1 || page > 10000)
      throw new Error('Circle course page limit reached.');
    this.api.requireBudget(
      this.hasCurrentAccess() ? (this.verifiedCourses.has(courseId) ? 1 : 2) : 5,
    );
    if (!this.verifiedCourses.has(courseId)) await this.verifyCourse(courseId);
    const raw = await this.api.headlessGet(
      `courses/${courseId}/quiz_attempts`,
      await this.access(),
      {
        page: String(page),
        per_page: String(this.ctx.config.pageSize),
      },
    );
    const checked = Page.safeParse(raw);
    if (!checked.success) throw new Error('Circle returned invalid quiz-result page metadata.');
    const parsed = checked.data;
    if (
      parsed.page !== page ||
      parsed.per_page !== this.ctx.config.pageSize ||
      parsed.records.length > this.ctx.config.pageSize ||
      (parsed.has_next_page && !parsed.records.length)
    )
      throw new Error('Circle returned unexpected quiz-result pagination.');
    return parsed;
  }
}

/** Uses the Admin member→user mapping. No emails, scores, answers or activity timestamps. */
export function quizResult(
  ctx: Ctx,
  record: Record<string, unknown>,
  courseId: string,
  account: { memberId: string; userId: string },
): QuizResultSnapshot | null {
  if (!ctx.config.courseIds.includes(courseId)) throw new Error('Circle course is not selected.');
  const attemptId = optionalId(record.id);
  const quizId = optionalId(record.quiz_id);
  const memberId = optionalId(optionalRow(record.community_member)?.id);
  const parsed = optionalTimestamp(record.created_at);
  if (!attemptId || !quizId || !memberId || !parsed) return null;
  const created = preciseIsoTimestamp(String(record.created_at), parsed);
  const observedAt = ctx.now();
  if (compareInstants(created, observedAt) > 0) return null;
  if (account.memberId !== memberId)
    throw new Error('Circle quiz result belongs to another member.');
  return {
    externalId: identity(ctx, account.userId),
    courseId,
    quizId,
    attemptId,
    attemptCreatedAt: created,
    result: record.result === 'passed' || record.result === 'failed' ? record.result : null,
    observedAt,
  };
}
