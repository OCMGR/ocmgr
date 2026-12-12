import { injectTraceContext, linkFrom } from '@ocmgr/telemetry';
/** Reserved transport metadata; never presented to application Zod schemas. */
export function tracedPayload(payload: unknown): object {
  const parent = injectTraceContext();
  if (!parent || !payload || typeof payload !== 'object' || Array.isArray(payload))
    return payload as object;
  return { ...payload, __trace: parent };
}
export function jobPayload(data: unknown): unknown {
  if (!data || typeof data !== 'object' || Array.isArray(data) || !Object.hasOwn(data, '__trace'))
    return data;
  const { __trace: _trace, ...payload } = data as Record<string, unknown>;
  return payload;
}
export function jobLinks(data: unknown) {
  const link = linkFrom(
    data && typeof data === 'object' && '__trace' in data ? data.__trace : undefined,
  );
  return link ? [link] : [];
}
