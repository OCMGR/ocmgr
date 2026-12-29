import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  applyJson,
  JsonPointer,
  jsonPointer,
  loadCatalogue,
  Mapping,
  mappingById,
  parseMapping,
} from '@ocmgr/connector-catalogue';
import {
  ActivityTitle,
  authenticatesByUrlSecret,
  CommunityEvent,
  type Connector,
  type ConnectorContext,
  IngestValidationError,
  SHORT_URL_SECRET_MESSAGE,
  urlSecretTooShort,
  type WebhookRequest,
} from '@ocmgr/core';
import { z } from 'zod';

export const GenericConfig = z.strictObject({
  connector: z.literal('generic').optional(),
  manual: z
    .boolean()
    .optional()
    .describe(
      'Reserved Manual connection: strict metadata-only activity through authenticated push.',
    ),
  mapping: z
    .union([z.string().min(1), Mapping])
    .default('generic-users-activities')
    .superRefine((value, ctx) => {
      const available = [...loadCatalogue().byId.values()].filter((m) => m.format === 'json');
      if (
        typeof value === 'string' ? !available.some((m) => m.id === value) : value.format !== 'json'
      )
        ctx.addIssue({
          code: 'custom',
          message: `Choose a JSON mapping: ${available.map((m) => m.id).join(', ')}, or an inline JSON mapping.`,
        });
    }),
  dedupeKey: JsonPointer.optional(),
  trusted: z.boolean().default(false),
  signature: z
    .strictObject({
      header: z
        .string()
        .regex(/^[a-zA-Z0-9-]+$/)
        .default('x-ocmgr-signature'),
      algorithm: z.enum(['hmac-sha256', 'none']).default('hmac-sha256'),
      prefix: z.string().max(100).default('sha256='),
      encoding: z.enum(['hex', 'base64']).default('hex'),
    })
    .default({
      header: 'x-ocmgr-signature',
      algorithm: 'hmac-sha256',
      prefix: 'sha256=',
      encoding: 'hex',
    }),
});
export type GenericConfig = z.infer<typeof GenericConfig>;
export function genericMapping(config: GenericConfig): Mapping {
  const mapping =
    typeof config.mapping === 'string'
      ? mappingById(config.mapping)
      : parseMapping(JSON.stringify(config.mapping), 'inline.json');
  if (mapping.format !== 'json') throw new Error('Generic sources require a JSON mapping');
  return mapping;
}
export function constantTimeSecret(actual: string | undefined, expected: string): boolean {
  if (actual === undefined || expected.length === 0) return false;
  // Fixed-size hashes avoid timing and length oracles.
  return timingSafeEqual(
    createHash('sha256').update(actual).digest(),
    createHash('sha256').update(expected).digest(),
  );
}
export function verifyGenericSignature(
  raw: Uint8Array,
  headers: Record<string, string>,
  secret: string,
  config: GenericConfig,
): boolean {
  if (!secret || config.signature.algorithm === 'none') return false;
  const supplied = headers[config.signature.header.toLowerCase()];
  const signature =
    config.signature.prefix +
    createHmac('sha256', secret).update(raw).digest(config.signature.encoding);
  return constantTimeSecret(supplied, signature);
}
export function genericDeliveryId(
  config: GenericConfig,
  payload: unknown,
  headers: Record<string, string>,
  raw: Uint8Array,
): string {
  const mapping = genericMapping(config);
  const selected =
    config.dedupeKey === undefined ? undefined : jsonPointer(payload, config.dedupeKey);
  const id =
    selected ??
    (mapping.delivery_id_header === undefined ? undefined : headers[mapping.delivery_id_header]);
  if (id !== undefined && id !== null) {
    if (
      !['string', 'number'].includes(typeof id) ||
      String(id).length === 0 ||
      String(id).length > 512 ||
      String(id).includes('\0')
    )
      throw new Error('Delivery ID must be a nonempty scalar of at most 512 characters');
    return String(id);
  }
  return createHash('sha256').update(raw).digest('hex');
}
/** The mapping a generic source uses when it names none: the standard JSON format. */
export const STANDARD_MAPPING_ID = 'generic-users-activities';

/**
 * Why a standard-format payload's activity titles cannot be stored, or
 * `undefined` when they can (ADR 0037's amendment).
 *
 * A pushed activity may carry a `title`, stored as the activity's title so
 * Title contains, routing cards and Needs a reply can show it. It is a short
 * label, capped by the same `ActivityTitle` schema as the Manual source's, and
 * never message text (ADR 0007). Push refuses the whole payload at intake with
 * this message; a signed webhook delivery fails processing with it, which the
 * intake log shows. A custom mapping is the operator's own and is not checked.
 */
export function standardTitleProblem(config: GenericConfig, payload: unknown): string | undefined {
  if (config.manual || config.mapping !== STANDARD_MAPPING_ID) return undefined;
  if (typeof payload !== 'object' || payload === null) return undefined;
  const activities = (payload as { activities?: unknown }).activities;
  if (!Array.isArray(activities)) return undefined;
  for (const [index, activity] of activities.entries()) {
    if (typeof activity !== 'object' || activity === null) continue;
    const title = (activity as { title?: unknown }).title;
    if (title === undefined || title === null) continue;
    const parsed = ActivityTitle.safeParse(title);
    if (parsed.success) continue;
    return `activities[${index}].title: ${parsed.error.issues[0]?.message ?? 'invalid title'}. Send message text as "text", which Datum reads once and does not store.`;
  }
  return undefined;
}

export function parseGenericPayload(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    // JSON.parse may echo the source content; only our guidance is safe to retain.
    throw new IngestValidationError('Generic delivery must contain valid JSON');
  }
}

/** Standard push event metadata; attendance itself remains timestamped activity. */
export const GenericCommunityEvent = CommunityEvent.pick({ startsAt: true }).extend({
  id: z.string().min(1).max(512),
  name: ActivityTitle,
  capacity: z.int().positive(),
});
function standardEvents(config: GenericConfig, payload: unknown): CommunityEvent[] {
  if (config.manual || config.mapping !== STANDARD_MAPPING_ID) return [];
  const activities = jsonPointer(payload, '/activities');
  if (!Array.isArray(activities)) return [];
  const events = new Map<string, CommunityEvent>();
  for (const activity of activities) {
    const raw = jsonPointer(activity, '/event');
    if (raw === undefined) continue;
    const parsed = GenericCommunityEvent.safeParse(raw);
    if (!parsed.success)
      throw new IngestValidationError(
        'Activity event requires id, name, startsAt and positive integer capacity',
      );
    const event = parsed.data;
    events.set(
      event.id,
      CommunityEvent.parse({
        externalId: event.id,
        threadRef: `generic:event:${event.id}`,
        title: event.name,
        startsAt: event.startsAt,
        endsAt: null,
        timezone: null,
        venue: 'unknown',
        platform: null,
        url: null,
        status: 'scheduled',
        cancellationKnown: false,
      }),
    );
  }
  return [...events.values()];
}

export function mapGenericPayload(ctx: ConnectorContext<GenericConfig>, payload: unknown) {
  if (ctx.config.manual) throw new Error('Manual activity accepts authenticated push only');
  const titleProblem = standardTitleProblem(ctx.config, payload);
  if (titleProblem !== undefined) throw new IngestValidationError(titleProblem);
  const events = standardEvents(ctx.config, payload);
  const page = applyJson(genericMapping(ctx.config), payload, {
    connectionId: ctx.connectionId,
    ingestRunId: ctx.ingestRunId,
    observedAt: ctx.now(),
  });
  // A mapping or caller-supplied "verified" field cannot buy a deterministic
  // match. The admin-controlled trusted dial is the compatibility API's dial.
  page.fragments = page.fragments.map((f) => ({
    ...f,
    source: 'generic',
    verified: ctx.config.trusted && f.field === 'email',
  }));
  page.activities = page.activities.map((a) => ({ ...a, source: 'generic' }));
  return { ...page, ...(events.length ? { events } : {}) };
}
/**
 * Whether a payload maps to nothing at all under this connection's mapping: no
 * account, activity, label or event. Invalid records throw so authenticated push can refuse them before storing a receipt.
 */
export function mapsToNothing(config: GenericConfig, payload: unknown): boolean {
  const page = applyJson(genericMapping(config), payload, {
    connectionId: '00000000-0000-0000-0000-000000000000',
    ingestRunId: '00000000-0000-0000-0000-000000000000',
    observedAt: new Date(0).toISOString(),
  });
  return (
    standardEvents(config, payload).length === 0 &&
    Object.values(page).every((value) => !Array.isArray(value) || value.length === 0)
  );
}

/** Authenticate without invoking a mapping or performing provider I/O. */
export function verifyGenericWebhook(
  ctx: ConnectorContext<GenericConfig>,
  req: WebhookRequest,
): void {
  const secret = ctx.credentials.secret ?? '';
  const path = new URL(req.url).pathname.split('/');
  let pathSecret: string | undefined;
  if (
    path.length === 5 &&
    path[1] === 'webhooks' &&
    path[2] === 'generic' &&
    path[3] === ctx.connectionId
  ) {
    try {
      pathSecret = decodeURIComponent(path[4] ?? '');
    } catch {
      /* unauthenticated */
    }
  }
  if (
    !constantTimeSecret(pathSecret, secret) &&
    !verifyGenericSignature(Buffer.from(req.rawBody), req.headers, secret, ctx.config)
  )
    throw new Error('Invalid webhook signature');
}

export const genericConnector: Connector<GenericConfig, null> = {
  name: 'generic',
  source: 'generic',
  runKind: 'webhook',
  webhookSecretKey: 'secret',
  verifyWebhook: verifyGenericWebhook,
  configSchema: GenericConfig,
  cursorSchema: z.null(),
  // Datum creates the source for activity added by hand. Turning a push source
  // into it would close the push source's webhook and pass its Verify.
  configUpdateRefusal: (before, after) =>
    Object.keys(before).length > 0 && (before.manual === true) !== (after.manual === true)
      ? 'manual: a source cannot be switched between Push API and activity added by hand.'
      : undefined,
  setup: {
    auth: { kind: 'secret' },
    inputs: [
      { name: 'mapping', label: 'JSON mapping', kind: 'json', required: false },
      { name: 'dedupeKey', label: 'Delivery ID JSON pointer', kind: 'string', required: false },
      {
        name: 'trusted',
        label: 'Trust pushed email verification',
        kind: 'boolean',
        required: false,
      },
      {
        name: 'signature',
        label: 'Webhook signature configuration',
        kind: 'json',
        required: false,
      },
      { name: 'secret', label: 'Webhook secret', kind: 'secret', required: true },
    ],
    humanSteps: [
      {
        human_url: 'https://ocmgr.com/docs/sources/webhooks',
        what_to_say:
          'Enter at least 32 random characters in Webhook secret and press Verify. Then get the address with Webhook URL on the source (<PUBLIC_URL>/webhooks/generic/<connectionId>, or a hosted gateway URL), give it to your vendor, and have the vendor sign deliveries with HMAC-SHA256 using the same secret. A vendor that cannot sign can use a secret URL instead. Scripts push with an API key to /v1/sources/<connectionId>/push.',
      },
    ],
    verify: {
      description:
        'Validate the JSON mapping and check that a per-connection webhook secret is stored.',
    },
  },
  async verify(ctx) {
    try {
      const mapping = genericMapping(ctx.config);
      // Activity added by hand arrives through Datum itself: no vendor, no secret.
      if (ctx.config.manual)
        return {
          ok: true,
          message: 'Ready for activity added by hand.',
          details: { mapping: mapping.id },
        };
      // A source that cannot sign is proved by its URL alone.
      if (
        authenticatesByUrlSecret(genericConnector, ctx.config) &&
        urlSecretTooShort(ctx.credentials.secret)
      )
        return {
          ok: false,
          message: SHORT_URL_SECRET_MESSAGE,
          details: {
            mapping: mapping.id,
            webhookPath: `/webhooks/generic/${ctx.connectionId}`,
            gatewaySecret: 'too_short',
          },
        };
      return {
        ok: Boolean(ctx.credentials.secret),
        message: ctx.credentials.secret
          ? 'Mapping and webhook secret are ready.'
          : "Store the webhook secret as the connection's `secret` credential.",
        details: { mapping: mapping.id, webhookPath: `/webhooks/generic/${ctx.connectionId}` },
      };
    } catch {
      return { ok: false, message: 'The JSON mapping is invalid or unavailable.', details: {} };
    }
  },
  async discover(ctx) {
    return { streams: Object.keys(genericMapping(ctx.config).streams) };
  },
  async backfill() {
    return { fragments: [], activities: [], nextCursor: null, stats: {} };
  },
  async handleWebhook(ctx, req: WebhookRequest) {
    if (!ctx.webhookVerified) verifyGenericWebhook(ctx, req);
    const payload = parseGenericPayload(req.rawBody);
    return {
      ...mapGenericPayload(ctx, payload),
      providerEventId: genericDeliveryId(
        ctx.config,
        payload,
        req.headers,
        Buffer.from(req.rawBody),
      ),
    };
  },
};
