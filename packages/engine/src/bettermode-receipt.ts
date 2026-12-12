const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** Bettermode sends the whole network's subscriptions to the app. Keep only the selected space
 * and a published, attributed post. Its signed reply still belongs to that space when the
 * embedded parent is anonymous or lives elsewhere; retain the reply without that snapshot. */
export function bettermodeReceipt(config: Record<string, unknown>, payload: unknown) {
  const envelope = record(payload);
  const data = record(envelope?.data);
  const name = data?.name;
  if (envelope?.type !== 'SUBSCRIPTION') return payload;
  if (config.networkId && envelope.networkId !== config.networkId) return null;
  if (typeof name !== 'string') return payload;
  if (!/^(post|space_membership|reaction)\./.test(name)) return payload;
  const object = record(data?.object);
  const spaces = config.spaceIds;
  const selected = (id: unknown) =>
    !Array.isArray(spaces) || spaces.length === 0 || spaces.includes(id);
  if (!selected(object?.spaceId)) return null;
  if (!name.startsWith('post.')) return payload;
  if (
    name !== 'post.published' ||
    object?.status !== 'PUBLISHED' ||
    object.isAnonymous !== false ||
    !object.publishedAt
  )
    return null;
  const parent = record(object.repliedTo);
  if (parent && (parent.isAnonymous !== false || !selected(parent.spaceId)))
    return { ...envelope, data: { ...data, object: { ...object, repliedTo: null } } };
  return payload;
}
