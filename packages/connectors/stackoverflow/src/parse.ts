import { transientHtmlBody } from '@ocmgr/connector-http';
import {
  type ActivityEvent,
  type ConnectorContext,
  type IdentityFragment,
  type ObservationField,
  profileRefFromUrl,
  type SourceKind,
} from '@ocmgr/core';

type Context = Pick<ConnectorContext, 'connectionId' | 'ingestRunId' | 'now'>;
export function fragments(
  ctx: Context,
  source: SourceKind,
  id: string,
  values: Partial<Record<ObservationField, string | null | undefined>>,
): IdentityFragment[] {
  return Object.entries(values)
    .filter(
      (entry): entry is [ObservationField, string] =>
        typeof entry[1] === 'string' && entry[1].trim().length > 0,
    )
    .map(([field, value]) => ({
      source,
      connectionId: ctx.connectionId,
      externalId: id,
      field,
      value,
      verified: false,
      observedAt: ctx.now(),
      ingestRunId: ctx.ingestRunId,
    }));
}
export function profileUrls(
  ctx: Context,
  source: SourceKind,
  id: string,
  urls: (string | null | undefined)[],
): IdentityFragment[] {
  return urls.flatMap((url) => {
    if (!url) return [];
    const ref = profileRefFromUrl(url);
    if (!ref) return [];
    return fragments(ctx, source, id, {
      url,
      ...(ref.platform !== 'site' ? { xref: ref.ref } : {}),
    });
  });
}
export function activity(
  ctx: Context,
  source: SourceKind,
  id: string,
  user: string,
  type: string,
  occurredAt: string,
  payload: Record<string, unknown>,
  ref?: string,
  body?: string,
): ActivityEvent {
  return {
    ...transientHtmlBody(body),
    source,
    connectionId: ctx.connectionId,
    externalId: id,
    identityExternalId: user,
    type,
    occurredAt,
    payload: { ...payload, networkVisibility: 'public' },
    ingestRunId: ctx.ingestRunId,
    ...(ref ? { ref } : {}),
  };
}
