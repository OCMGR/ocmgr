/** The documented callbacks we can replay using current provider records.
 * Unrecognised events remain available for operator inspection. */
const creations = new Set([
  'conversation.Started',
  'question.Asked',
  'idea.Submitted',
  'article.Created',
  'article.Published',
  'productUpdate.Created',
  'productUpdate.Published',
]);
const replies = new Set([
  'conversation.Replied',
  'question.Replied',
  'idea.Replied',
  'article.Replied',
  'productUpdate.Replied',
]);

export function gainsightContentHidden(data: {
  visibility?: unknown;
  status?: unknown;
  trashed?: unknown;
  spam?: unknown;
  pendingApproval?: unknown;
}) {
  return (
    (data.visibility !== undefined && data.visibility !== 'visible') ||
    data.status === 'draft' ||
    data.trashed === true ||
    data.spam === true ||
    data.pendingApproval === true
  );
}

export function gainsightWebhookReferences(
  event: string | undefined,
  payload: unknown,
): Record<string, string | boolean> | undefined {
  if (!event) return undefined;
  const kindId = `${event.split('.')[0]}Id`;
  let keys: string[];
  if (creations.has(event)) keys = [kindId, 'id', 'publicId'];
  else if (replies.has(event)) keys = [kindId, 'publicId', 'id', 'publicReplyId', 'authorId'];
  else if (event === 'question.Answered')
    keys = [kindId, 'publicId', 'replyId', 'replyPublicId', 'replyAuthorId', 'markedAsAnswerBy'];
  else if (event === 'IdentityAccess.UserRegistered' || event === 'integration.UserProfileUpdated')
    keys = ['userId'];
  else return undefined;
  const out: Record<string, string | boolean> = {};
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return out;
  const data = payload as Record<string, unknown>;
  if (data.withheld === true || gainsightContentHidden(data)) return { withheld: true };
  for (const key of keys) {
    const value = data[key];
    if (typeof value === 'string' && /^\d+$/.test(value)) out[key] = value;
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
      out[key] = String(value);
  }
  // Keep the documented ISO spelling: it is part of the acceptance activity ID.
  if (
    event === 'question.Answered' &&
    typeof data.answeredAt === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})$/.test(
      data.answeredAt,
    )
  )
    out.answeredAt = data.answeredAt;
  return out;
}
