import { transientMaybeHtmlBody } from '@ocmgr/connector-http';
import type {
  ActivityEvent,
  ConnectorContext,
  IdentityFragment,
  ObservationField,
  SourceKind,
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
    // An event description is HTML or plain text depending on how it was written.
    ...transientMaybeHtmlBody(body),
    source,
    connectionId: ctx.connectionId,
    externalId: id,
    identityExternalId: user,
    type,
    occurredAt,
    payload,
    ingestRunId: ctx.ingestRunId,
    ...(ref ? { ref } : {}),
  };
}
