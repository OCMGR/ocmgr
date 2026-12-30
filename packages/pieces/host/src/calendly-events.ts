import { datetime, jsonPointer } from '@ocmgr/connector-catalogue';
import { type ConnectorContext, stripTrailingCharacters } from '@ocmgr/core';
import { z } from 'zod';
import type { PieceMapping } from './catalogue.js';
import { callPiece, type PieceConfig, PieceHttpError, type PieceRuntime } from './runtime.js';

const eventUri = /^https:\/\/api\.calendly\.com\/scheduled_events\/([A-Za-z0-9-]{1,64})$/;

/** A listing can include a trailing slash or query. Only the resource path
 * identifies an event. The collection itself also has a last segment. */
export function listedCalendlyEventId(uri: string): string | null {
  const resource = stripTrailingCharacters(uri.trim().replace(/[?#].*$/s, ''), '/');
  return eventUri.exec(resource)?.[1] ?? null;
}

/** Calendly dates the envelope separately from the invitee action. Use the same
 * clock as backfill, falling back to the envelope for older deliveries.
 * Preserve the raw value for sub-millisecond precision. */
export function calendlyInviteeRecord(input: unknown): unknown {
  const name = jsonPointer(input, '/event');
  const event = typeof name === 'string' ? name.trim() : '';
  if (event !== 'invitee.created' && event !== 'invitee.canceled') return input;
  const time = jsonPointer(
    input,
    event === 'invitee.canceled' ? '/payload/cancellation/created_at' : '/payload/created_at',
  );
  return typeof time === 'string' && datetime(time) !== null
    ? { ...(input as Record<string, unknown>), created_at: time }
    : input;
}

const CurrentEvent = z.object({
  uri: z.string().regex(eventUri),
  name: z.string().min(1),
  status: z.enum(['active', 'canceled']),
  start_time: z.iso.datetime({ offset: true }),
  end_time: z.iso.datetime({ offset: true }).nullable().optional(),
  location: z.object({ type: z.string() }).nullable().optional(),
  event_memberships: z.array(z.object({ user: z.string() })).optional(),
});

/** Historical invitee deliveries must not rewind the scheduled event's metadata. */
export async function currentCalendlyEvent(
  mapping: PieceMapping,
  ctx: ConnectorContext<PieceConfig>,
  uri: unknown,
  runtime: PieceRuntime,
) {
  const id = typeof uri === 'string' ? eventUri.exec(uri)?.[1] : undefined;
  if (!id) throw new Error('Invalid Calendly scheduled event reference');
  try {
    const outcome = await callPiece(
      mapping,
      ctx,
      {
        kind: 'action',
        name: 'custom_api_call',
        propsValue: {
          method: 'GET',
          url: { url: `/scheduled_events/${id}` },
          headers: {},
          queryParams: {},
          body_type: 'none',
          failsafe: false,
          timeout: 10,
          followRedirects: false,
        },
      },
      runtime,
      10000,
    );
    const response = outcome.result as { status?: number; body?: { resource?: unknown } } | null;
    if (response?.status !== 200) throw new PieceHttpError(response?.status ?? 502);
    const parsed = CurrentEvent.safeParse(response.body?.resource);
    if (!parsed.success || parsed.data.uri !== uri)
      throw new Error('Invalid Calendly scheduled event response');
    if (
      ctx.config.scope !== 'organization' &&
      !parsed.data.event_memberships?.some((host) => host.user === ctx.config.user)
    )
      return null;
    return parsed.data;
  } catch (error) {
    // A removed event can still have valid historical invitee activity. Keep that
    // history, but leave existing event metadata untouched rather than guessing.
    if (error instanceof PieceHttpError && [404, 410].includes(error.status)) return null;
    throw error;
  }
}
