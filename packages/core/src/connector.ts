/**
 * The connector contract (ADR 0005). Pure: shapes and interfaces only, no I/O.
 *
 * A connector turns one source (a GitHub org, a Slack export, ...) into
 * `IdentityFragment`s and `ActivityEvent`s in bounded, cursor-addressed pages.
 * The cursor is opaque to the engine and validated by the connector's own Zod
 * schema, so a run can stop after any page and resume from the persisted cursor.
 *
 * `setup` is data, not code: the inputs a connection needs, the vendor clicks a
 * human must make (`{human_url, what_to_say}`, ADR 0019) and what `verify`
 * checks, so `ocmgr connect`, the `setup_*` MCP tools and the web form can
 * all render it.
 */

import { z } from 'zod';
import { AttendanceObservation } from './attendance.js';
import { CrmAssertion } from './crm.js';
import { GamificationSnapshot } from './gamification.js';
import { PresenceSignal } from './presence.js';
import { QuizResultSnapshot } from './quiz-results.js';
import { ActivityEvent, IdentityFragment, type SourceKind } from './types.js';

// ---------------------------------------------------------------------------
// Setup descriptor
// ---------------------------------------------------------------------------

export const SetupInput = z.object({
  /**
   * Key in the connection config (or credentials for secrets). A dotted name
   * addresses a nested config key: `tightknit.enabled` is the `enabled` key of
   * the `tightknit` object, `{"tightknit":{"enabled":true}}`, on every surface
   * (CLI `--config`, REST, MCP and the web form, which nests it for you). The
   * dotted string itself is not a config key, and a strict connector schema
   * refuses it. Secret inputs are never dotted.
   */
  name: z.string().min(1),
  label: z.string().min(1),
  kind: z.enum(['string', 'secret', 'path', 'url', 'boolean', 'json']),
  required: z.boolean().default(true),
  description: z.string().optional(),
  /**
   * The closed set of values a `string` input takes, when it has one — an
   * enrichment provider is `pdl`, `apollo` or `mcp` and nothing else. A form
   * renders these as a menu rather than asking somebody to type a token that
   * has to match exactly; a terminal lists them. Two at least: one option is
   * a constant, not an input.
   */
  options: z.array(z.string().min(1)).min(2).optional(),
  /** Environment variable that supplies the value when unset. */
  env: z.string().optional(),
});
export type SetupInput = z.infer<typeof SetupInput>;

/** An unavoidable vendor click, phrased for an agent to relay to its human. */
export const HumanStep = z.object({
  human_url: z.string().min(1),
  what_to_say: z.string().min(1),
});
export type HumanStep = z.infer<typeof HumanStep>;

/** Purpose of an authorization; sinks may need additional write scopes. */
export const ConnectionAuthScopes = z.enum(['source', 'sinks']);
export type ConnectionAuthScopes = z.infer<typeof ConnectionAuthScopes>;

export const OAuth2Auth = z
  .object({
    kind: z.literal('oauth2'),
    authorizeUrl: z.string().min(1),
    tokenUrl: z.string().min(1),
    scopes: z.array(z.string().min(1)),
    pkce: z.enum(['S256', 'none']),
    /** basic-pkce-body sends both credentials for PKCE; basic-client-id sends only the ID in every body. */
    tokenAuth: z.enum(['basic', 'body', 'basic-pkce-body', 'basic-client-id', 'none']),
    refresh: z.enum(['standard', 'none']),
    /** Public client identity supplied by this instance's metadata document. */
    clientIdMetadata: z.boolean().optional(),
    /** Derived from reviewed mapping props; short endpoint placeholders are closed enums. */
    endpointParams: z
      .record(
        z.string(),
        z
          .object({
            values: z.array(z.string().min(1)).min(1),
            default: z.string().optional(),
          })
          .strict(),
      )
      .optional(),
    extraAuthorizeParams: z.record(z.string(), z.string()).optional(),
    /**
     * Secret inputs that replace the OAuth client pair when one of them is
     * given: Slack's app configuration token or bot token, Meetup's pasted
     * access token. With any listed, `renderSetup` makes the pair optional
     * (the form still asks for both or neither, and for the pair when none of
     * these is filled), so a documented token path is not blocked by two
     * fields it never uses.
     */
    tokenInputs: z.array(z.string().min(1)).min(1).optional(),
  })
  .strict();
export type OAuth2Auth = z.infer<typeof OAuth2Auth>;

/** Values belong to the console step that uses them. Arrays render as event/permission chips. */
export const OwnAppValue = z.strictObject({
  label: z.string().min(1),
  value: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional(),
  kind: z
    .enum(['url', 'scope', 'scopes', 'choice', 'text', 'empty', 'after_connect', 'events'])
    .optional(),
  group: z.string().min(1).optional(),
  copy: z.boolean().optional(),
  mono: z.boolean().optional(),
  note: z.string().min(1).optional(),
});
export const OwnAppGuide = z.strictObject({
  vendor: z.string().min(1),
  /** Customer apps are supported even when this server offers an instance app. */
  customerApp: z.boolean().optional(),
  /** Token guides share the layout without asking the owner to register an app. */
  mode: z.enum(['app', 'token']).optional(),
  connectLabel: z.string().min(1).optional(),
  /** Input definitions for the alternative path, separate from instance approval inputs. */
  inputs: z.array(SetupInput).optional(),
  steps: z
    .array(
      z.strictObject({
        title: z.string().min(1),
        instruction: z.string().min(1),
        values: z.array(OwnAppValue),
        warning: z.string().min(1).optional(),
        link: z.strictObject({ label: z.string().min(1), url: z.string().min(1) }).optional(),
        /** Names in setup.inputs or ownApp.inputs, including the implied OAuth client pair. */
        inputs: z.array(z.string().min(1)).min(1).optional(),
        afterConnect: z.boolean().optional(),
        optional: z.boolean().optional(),
      }),
    )
    .min(1),
  /** The instance app's permission summary, shared by every presentation. */
  instance: z
    .strictObject({
      description: z.string().min(1),
      values: z.array(OwnAppValue),
      note: z.string().min(1),
      disclosure: z.string().min(1).optional(),
    })
    .optional(),
});
export type OwnAppGuide = z.infer<typeof OwnAppGuide>;

export const ConnectorSetup = z
  .object({
    auth: z.union([z.object({ kind: z.literal('secret') }).strict(), OAuth2Auth]).optional(),
    inputs: z.array(SetupInput),
    humanSteps: z.array(HumanStep),
    ownApp: OwnAppGuide.optional(),
    /** Rendered availability: the instance app is the primary authorization path. */
    instanceApp: z.boolean().optional(),
    /** What `verify(ctx)` checks, in one sentence. */
    verify: z.object({ description: z.string().min(1) }),
  })
  .strict();
export type ConnectorSetup = z.infer<typeof ConnectorSetup>;

/** Public client metadata path shared by setup guidance and the OAuth document. */
export const POSTHOG_CLIENT_PATH = '/oauth/clients/posthog.json';

/** The registered callback spelling shared by setup guidance and OAuth. */
export function connectorCallbackPath(kind: string): string {
  // Zoom accepts an encoded colon at authorization but rejects token exchange.
  // Preserve every other provider's already-registered callback spelling.
  const pathKind = kind === 'piece:zoom' ? kind : encodeURIComponent(kind);
  return `/connect/${pathKind}/callback`;
}

// Token alternatives and optional settings are not additional requirements.
function describeStepInputs(names: string[], setup: ConnectorSetup, guide: OwnAppGuide) {
  const alternatives =
    setup.auth?.kind === 'oauth2' && names.includes('clientId')
      ? (setup.auth.tokenInputs ?? [])
      : [];
  const fields = names.map((name) => ({
    name,
    input: setup.inputs.find((input) => input.name === name),
  }));
  const tokens = fields.filter(({ name }) => alternatives.includes(name));
  const labels = fields
    .filter(({ name }) => !alternatives.includes(name))
    .map(({ name, input }) => {
      if (name === 'clientId') return 'OAuth client ID';
      if (name === 'clientSecret') return 'OAuth client secret';
      return `${input?.label ?? name}${input?.required === false ? ' (optional)' : ''}`;
    });
  const alternative = tokens.length
    ? ` Instead of the OAuth client pair, you can supply ${tokens.map(({ name, input }) => input?.label ?? name).join(' or ')}.`
    : '';
  return `Enter ${labels.join(' and ')}. ${guide.connectLabel ?? `Save and connect with ${guide.vendor}`}.${alternative}`;
}

/** Add implied OAuth inputs and the exact callback the customer's app registers. */
export function renderSetup(
  setup: ConnectorSetup,
  publicUrl: string,
  kind: string,
  options: { instanceApp?: boolean } = {},
): ConnectorSetup {
  const redirect = new URL(connectorCallbackPath(kind), publicUrl).toString();
  // A callback needs provider state and cannot start consent. Keep it in
  // the registration values, and send people to the actual setup screen.
  const setupUrl = new URL(
    `${kind === 'piece:google-sheets' || kind === 'piece:salesforce' ? '/destinations' : '/sources'}/connect/${encodeURIComponent(kind)}`,
    publicUrl,
  ).href;
  const render = (text: string) =>
    text
      .replaceAll('<PUBLIC_URL>', publicUrl.replace(/\/$/, ''))
      .replaceAll('<ocmgr>', publicUrl.replace(/\/$/, ''))
      .replaceAll('<CALLBACK_URL>', redirect)
      .replaceAll('<REDIRECT_URI>', redirect)
      .replaceAll('<HUBSPOT_AUTH_JSON>', () =>
        JSON.stringify(
          {
            auth: {
              type: 'oauth',
              redirectUrls: [redirect],
              requiredScopes: setup.auth?.kind === 'oauth2' ? setup.auth.scopes : [],
              optionalScopes:
                setup.auth?.kind === 'oauth2'
                  ? (setup.auth.extraAuthorizeParams?.optional_scope ?? '')
                      .split(/\s+/)
                      .filter(Boolean)
                  : [],
              conditionallyRequiredScopes: [],
            },
          },
          null,
          2,
        ),
      )
      .replaceAll('<SCOPES>', setup.auth?.kind === 'oauth2' ? setup.auth.scopes.join(' ') : '')
      .replaceAll(
        '<OPTIONAL_SCOPES>',
        setup.auth?.kind === 'oauth2'
          ? (setup.auth.extraAuthorizeParams?.optional_scope ?? '')
          : '',
      );
  const renderValue = (row: z.infer<typeof OwnAppValue>) => ({
    ...row,
    label: render(row.label),
    ...(row.value !== undefined
      ? { value: Array.isArray(row.value) ? row.value.map(render) : render(row.value) }
      : {}),
    copy: row.copy ?? ['url', 'scope', 'scopes', 'events'].includes(row.kind ?? ''),
    ...(row.note ? { note: render(row.note) } : {}),
  });
  // Reuse the customer path's requirements for disclosure fields. This call has
  // instanceApp=false, so it cannot recurse again or require instance credentials.
  const customerInputs =
    options.instanceApp && setup.ownApp?.customerApp
      ? renderSetup(setup, publicUrl, kind).inputs
      : undefined;
  // Calendly has no customer OAuth app. Render its token requirement before
  // deriving the prose so both surfaces agree about the required field.
  if (kind === 'piece:calendly' && !options.instanceApp && setup.auth?.kind === 'oauth2')
    setup = {
      ...setup,
      inputs: setup.inputs.map((input) =>
        input.name === 'apiKey' ? { ...input, required: true } : input,
      ),
    };
  const ownApp = setup.ownApp
    ? {
        ...setup.ownApp,
        ...(customerInputs
          ? {
              inputs: customerInputs.filter((input) =>
                setup.ownApp?.steps.some((step) => step.inputs?.includes(input.name)),
              ),
            }
          : {}),
        steps: setup.ownApp.steps.map((step) => ({
          ...step,
          title: render(step.title),
          instruction: render(step.instruction),
          values: step.values.map(renderValue),
          ...(step.warning ? { warning: render(step.warning) } : {}),
          ...(step.link
            ? { link: { label: render(step.link.label), url: render(step.link.url) } }
            : {}),
        })),
        ...(setup.ownApp.instance
          ? {
              instance: {
                ...setup.ownApp.instance,
                description: render(setup.ownApp.instance.description),
                values: setup.ownApp.instance.values.map(renderValue),
                note: render(setup.ownApp.instance.note),
                ...(setup.ownApp.instance.disclosure
                  ? { disclosure: render(setup.ownApp.instance.disclosure) }
                  : {}),
              },
            }
          : {}),
      }
    : undefined;
  setup = {
    ...setup,
    ...(ownApp ? { ownApp } : {}),
    instanceApp: options.instanceApp ?? false,
    humanSteps: ownApp
      ? ownApp.steps.map((step, index) => ({
          human_url: step.link?.url ?? setupUrl,
          what_to_say: [
            `${index + 1}. ${step.title}${step.afterConnect ? ' (after you connect)' : ''}. ${step.instruction}`,
            ...step.values.map(
              (row) =>
                `${row.group ?? row.label}: ${row.kind === 'empty' ? 'Leave empty' : Array.isArray(row.value) ? row.value.join(', ') : (row.value ?? 'Shown after you connect')}${row.note ? `. ${row.note}` : ''}`,
            ),
            step.warning,
            step.inputs?.length ? describeStepInputs(step.inputs, setup, ownApp) : undefined,
          ]
            .filter(Boolean)
            .join(' '),
        }))
      : setup.humanSteps.map((step) => ({
          human_url: render(step.human_url),
          what_to_say: render(step.what_to_say),
        })),
  };
  // Keep the existing consent URL and wording first. Facts follow consent;
  // customer registration steps are an explicit alternative only where supported.
  const instanceFirst = (step: HumanStep) => {
    const facts = ownApp?.instance;
    return [
      step,
      ...(facts
        ? [
            {
              human_url: setupUrl,
              what_to_say: [
                facts.description,
                ...facts.values.map(
                  (row) =>
                    `${row.label}: ${Array.isArray(row.value) ? row.value.join(', ') : (row.value ?? '')}`,
                ),
                facts.note,
              ].join(' '),
            },
          ]
        : []),
      ...(ownApp?.customerApp ? setup.humanSteps : []).map((row, index) =>
        index === 0
          ? {
              ...row,
              what_to_say: `Or use your own ${ownApp?.vendor} app instead. ${row.what_to_say}`,
            }
          : row,
      ),
    ];
  };
  if (kind === 'github' && options.instanceApp)
    return ConnectorSetup.parse({
      ...setup,
      humanSteps: instanceFirst({
        human_url: setupUrl,
        what_to_say:
          'Press Connect to install Datum’s GitHub App in your organization. Choose the repositories and approve the permissions shown by GitHub, then verify the connection. No app registration is needed.',
      }),
    });
  if (kind === 'discord' && options.instanceApp)
    return ConnectorSetup.parse({
      ...setup,
      inputs: setup.inputs.filter((input) => !['guildId', 'token'].includes(input.name)),
      humanSteps: instanceFirst({
        human_url: setupUrl,
        what_to_say:
          'Press Connect to add Datum’s bot to a server you manage. Choose the server and approve View Channels and Read Message History, then verify the connection. No bot registration, token or server ID is needed. Message content is discarded.',
      }),
    });
  if (setup.auth?.kind !== 'oauth2') return ConnectorSetup.parse(setup);
  if (options.instanceApp)
    return ConnectorSetup.parse({
      ...setup,
      inputs: setup.inputs.filter((input) => !['clientId', 'clientSecret'].includes(input.name)),
      humanSteps: instanceFirst({
        human_url: setupUrl,
        what_to_say:
          kind === 'piece:typeform'
            ? `Press Connect and approve Datum in Typeform (${setup.auth.scopes.join(' ')}), then choose the form and its email question. No app registration or client credentials are needed.`
            : kind === 'piece:calendly'
              ? `Press Connect and approve Datum in Calendly (${setup.auth.scopes.join(' ')}), then verify the connection. No app registration or client credentials are needed.`
              : kind === 'piece:google-sheets'
                ? `Press Connect and approve Datum in Google. The drive.file permission covers files created with or opened by this app. Then create and verify a Google Sheets destination. Destination verification creates a spreadsheet named "Datum community" in your Drive when none is configured. No Google Cloud project or client credentials are needed.`
                : 'Approve the Datum app, then finish setup and verify the connection.',
      }),
    });
  if (kind === 'piece:calendly')
    return ConnectorSetup.parse({ ...setup, auth: { kind: 'secret' } });
  if (setup.auth.clientIdMetadata) {
    const auth = setup.auth;
    const https = new URL(publicUrl).protocol === 'https:';
    const clientId = new URL(POSTHOG_CLIENT_PATH, publicUrl).toString();
    return ConnectorSetup.parse({
      ...setup,
      auth: https ? auth : { kind: 'secret' },
      inputs: setup.inputs
        .filter((input) => !['clientId', 'clientSecret'].includes(input.name))
        .map((input) =>
          !https && auth.tokenInputs?.includes(input.name) ? { ...input, required: true } : input,
        ),
      humanSteps: https
        ? [
            ...setup.humanSteps,
            {
              human_url: redirect,
              what_to_say: `Datum uses ${clientId} as its client ID metadata URL and ${redirect} as its redirect URI. Press Connect and approve Datum in PostHog, choosing the project you want to share. No app registration or client secret is needed.`,
            },
          ]
        : setup.humanSteps,
    });
  }
  const inputs = setup.inputs.filter((input) => !['clientId', 'clientSecret'].includes(input.name));
  const alternatives = (setup.auth.tokenInputs ?? []).map(
    (name) => inputs.find((input) => input.name === name)?.label ?? name,
  );
  const pair = (other: string) =>
    alternatives.length
      ? {
          required: false,
          description: `Enter together with ${other}. Leave both empty when you fill in ${alternatives.join(' or ')} instead.`,
        }
      : {};
  return ConnectorSetup.parse({
    ...setup,
    inputs: [
      ...inputs,
      // Both are `secret`, and the client *id* is not one because it is
      // confidential — it is one because that is where the code looks for it.
      // `/connect/{kind}/start` reads both out of the workspace vault, so a
      // descriptor calling `clientId` a `string` would put it in the list
      // `configInputs()` prints as connection config, `connection create`
      // would refuse it as a secret anyway, and the flow would then fail with
      // a CONFIG 500 for a value nobody was told where to put.
      {
        name: 'clientId',
        label: 'OAuth client ID',
        kind: 'secret',
        ...pair('OAuth client secret'),
      },
      {
        name: 'clientSecret',
        label: 'OAuth client secret',
        kind: 'secret',
        ...pair('OAuth client ID'),
      },
    ],
    humanSteps: ownApp?.steps.some((step) =>
      step.values.some((row) =>
        Array.isArray(row.value)
          ? row.value.some((value) => value.includes(redirect))
          : row.value?.includes(redirect),
      ),
    )
      ? setup.humanSteps
      : [
          ...setup.humanSteps,
          {
            human_url: redirect,
            what_to_say: `Register ${redirect} as the redirect URI in your own ${kind.replace(/^piece:/, '')} OAuth app. Enter its client ID and secret in OAuth client ID and OAuth client secret, then press Connect. An agent stores them with update_connection credentials.clientId and credentials.clientSecret, then calls connect_connection.`,
          },
        ],
  });
}

// ---------------------------------------------------------------------------
// Pages and requests
// ---------------------------------------------------------------------------

/**
 * A label a source asserts about one of its accounts: a tag, a segment it
 * belongs to, or a custom field's value (ADR 0023).
 *
 * Deliberately *not* an `IdentityFragment`. A fragment is evidence about who
 * somebody is and feeds the matcher; a label is the community's opinion about
 * them and must never reach it — a shared tag is not evidence that two accounts
 * are one person, and that is the whole "dumb upload" failure ADR 0008 exists
 * to prevent. Keeping them in separate channels is what makes it structurally
 * impossible rather than merely unimplemented.
 *
 * Addressed by `externalId` because that is what a connector knows: a CSV row
 * and a webhook both name an account, never a member. The engine resolves it to
 * the member the label belongs to.
 */
export const LabelAssertion = z.object({
  kind: z.enum(['tag', 'segment', 'custom']),
  /** The identity's `external_id` on the connection being ingested. */
  externalId: z.string().min(1),
  /** The tag's name, the segment's name, or the custom field's key. */
  key: z.string().min(1),
  /** The value, for `custom`. A tag and a segment are assignments, not values. */
  value: z.string().optional(),
  /** The caller's type word for a custom field: string, url, int, date, … */
  valueType: z.string().optional(),
  /** Names the system that invented the field, when a person did not. */
  providedBy: z.string().optional(),
});
export type LabelAssertion = z.infer<typeof LabelAssertion>;

/** Non-personal event state. Descriptions and attendee data have no field here. */
export const CommunityEvent = z.strictObject({
  externalId: z.string().min(1),
  threadRef: z.string().min(1),
  title: z.string(),
  startsAt: z.iso.datetime({ offset: true }),
  endsAt: z.iso.datetime({ offset: true }).nullable(),
  timezone: z.string().nullable(),
  venue: z.enum(['in_person', 'online', 'unknown']),
  platform: z.string().nullable(),
  url: z.string().nullable(),
  status: z.enum(['scheduled', 'cancelled']),
  /**
   * False when the source cannot say an event was cancelled, so `scheduled`
   * means only "not known to be cancelled": the stored row then keeps a
   * cancellation it already has (Luma's listing). Omitted, the
   * status is the source's word either way.
   */
  cancellationKnown: z.boolean().optional(),
  /**
   * False for a last-known snapshot whose metadata can no longer be read
   * authoritatively. Keep existing metadata on conflict, while still applying
   * explicit status. A first-seen event retains the supplied fallback fields.
   */
  metadataCurrent: z.boolean().optional(),
});
export type CommunityEvent = z.infer<typeof CommunityEvent>;

/**
 * What a source says about a conversation as a whole: a title, a
 * link, an answered state. Upserted into `thread_facts` by the page's
 * transaction, keyed on the thread's root `threadRef` exactly as
 * `threadRefOf` derives it (`slack:<channel id>:<ts>`). Never a body.
 */
export const ThreadFact = z.strictObject({
  threadRef: z.string().min(1).max(512),
  title: z.string().max(2000).nullable(),
  url: z.string().max(2048).nullable(),
  /** When an answer was observed to be chosen; null while none is. */
  answeredAt: z.iso.datetime({ offset: true }).nullable(),
  answerCount: z.number().int().nonnegative(),
  origin: z.enum(['slack', 'site']),
  postedAt: z.iso.datetime({ offset: true }),
  /** The root author's account id on this connection; never created from a fact. */
  rootExternalId: z.string().min(1).nullable(),
  source: z.literal('tightknit'),
});
export type ThreadFact = z.infer<typeof ThreadFact>;

/**
 * Who one event's roster lists, from a read that was complete and successful. A
 * connector never reports a partial or failed read here: the engine takes anybody
 * with an earlier yes who is missing to have withdrawn. Ids and answers only.
 */
export const EventRosterRead = z.strictObject({
  threadRef: z.string().min(1).max(512),
  /** When the roster was read, to tell an event still ahead from one under way. */
  readAt: z.iso.datetime({ offset: true }),
  listed: z
    .array(
      z.strictObject({
        externalId: z.string().min(1).max(256),
        /** Null for a row with no answer: the account is listed, its answer unknown. */
        status: z.string().min(1).max(64).nullable(),
      }),
    )
    .max(5000),
});
export type EventRosterRead = z.infer<typeof EventRosterRead>;

// Independent provider observations. These never count as contributions.
// The connector discards provider payloads and passes only these typed facts.
export const ProviderOutcome = z.discriminatedUnion('provider', [
  z.strictObject({
    provider: z.literal('tightknit'),
    key: z.string().regex(/^alog_[A-Za-z0-9]{12}$/),
    externalId: z.string().regex(/^prof_[A-Za-z0-9]{12}$/),
    kind: z.enum([
      'journey_completed',
      'milestone_completed',
      'award_given',
      'event_registered',
      'event_unregistered',
    ]),
    at: z.iso.datetime({ offset: true }),
  }),
  z.strictObject({
    provider: z.literal('slack-workflows'),
    key: z.string().regex(/^[A-Za-z0-9_-]{4,128}$/),
    at: z.iso.datetime({ offset: true }),
    micros: z.int().positive(),
    kind: z.enum([
      'workflow_execution_started',
      'workflow_execution_result',
      'workflow_step_started',
      'workflow_step_execution_result',
    ]),
    state: z.enum(['attempted', 'succeeded', 'failed']),
    step: z.int().min(1).max(1000).optional(),
    stepRef: z
      .string()
      .regex(/^[A-Za-z0-9_-]{4,128}$/)
      .optional(),
  }),
]);
export type ProviderOutcome = z.infer<typeof ProviderOutcome>;

const journeyId = z.string().regex(/^jour_[A-Za-z0-9]{12}$/);
const milestoneId = z.string().regex(/^mile_[A-Za-z0-9]{12}$/);
const providerLabel = z.string().trim().min(1).max(256);
/** A Tightknit journey as its community set it up: names only, no member data. */
export const JourneyDefinition = z.strictObject({
  id: journeyId,
  name: providerLabel,
  milestones: z.array(z.strictObject({ id: milestoneId, name: providerLabel })).max(100),
});
export type JourneyDefinition = z.infer<typeof JourneyDefinition>;
/**
 * One thing a member finished in a journey: a milestone, or the whole journey
 * when `milestoneId` is absent. A member earns each at most once, so the
 * journey and the member together name one run.
 */
export const JourneyProgress = z.strictObject({
  journeyId,
  externalId: z.string().regex(/^prof_[A-Za-z0-9]{12}$/),
  milestoneId: milestoneId.optional(),
  at: z.iso.datetime({ offset: true }),
});
export type JourneyProgress = z.infer<typeof JourneyProgress>;

/** One bounded page of a backfill. `nextCursor === null` means the backfill is complete. */
export const BackfillPage = z.object({
  outcomes: z.array(ProviderOutcome).max(100).optional(),
  journeys: z.array(JourneyDefinition).max(500).optional(),
  journeyProgress: z.array(JourneyProgress).max(100).optional(),
  /** On the page that completes a journey walk only: everything up to here has been read. */
  journeysThrough: z.iso.datetime().optional(),
  /** Durable connector state snapshot committed atomically with this page. */
  pieceStore: z.record(z.string(), z.unknown()).optional(),
  fragments: z.array(IdentityFragment),
  activities: z.array(ActivityEvent),
  presence: z.array(PresenceSignal).optional(),
  gamification: z.array(GamificationSnapshot).max(1000).optional(),
  quizResults: z.array(QuizResultSnapshot).max(1000).optional(),
  attendance: z.array(AttendanceObservation).max(1000).optional(),
  events: z.array(CommunityEvent).optional(),
  eventRosters: z.array(EventRosterRead).max(1).optional(),
  /**
   * What this source's own user list says about who is not a person. Evidence for
   * classifying stored accounts. It changes nothing by itself, except that an
   * account listed as a person stops being excluded.
   */
  nonPersonAccounts: z
    .strictObject({
      bots: z.array(z.string().min(1).max(256)),
      people: z.array(z.string().min(1).max(256)),
      observedAt: z.iso.datetime({ offset: true }),
    })
    .optional(),
  threads: z.array(ThreadFact).optional(),
  crmAssertions: z.array(CrmAssertion).max(200).optional(),
  /**
   * Tags, segment memberships and custom-field values this page asserts.
   * Optional, like `warnings`: most connectors have no labels to send, and
   * making them all write `labels: []` would be a change to every connector to
   * say nothing.
   */
  labels: z.array(LabelAssertion).optional(),
  /** CSV label recipients with profile evidence on another page of this same file. */
  csvLabelOwners: z.array(z.string().min(1)).optional(),
  nextCursor: z.unknown().nullable(),
  /** Free-form counters for the run log (requests made, items skipped, ...). */
  stats: z.record(z.string(), z.number()).default({}),
  /**
   * Degradations the run survived, one sentence each: a field the credentials
   * could not read, a stream the source refused. The page still succeeded, so
   * these are not errors — the engine collects them onto the backfill report
   * (deduplicated; a per-page condition repeats on every page).
   */
  warnings: z.array(z.string()).optional(),
  /**
   * An opt-in part of the source could not be read at all, in one sentence with
   * nothing from the provider in it: its credential was revoked, its selection
   * was deleted. The page succeeds so that the required streams keep moving, but
   * unlike a warning this stops something the owner asked for until they act, so
   * the engine records it as a failed verification.
   */
  optionalScopeFailure: z.string().optional(),
});
export type BackfillPage<Cursor = unknown> = Omit<z.infer<typeof BackfillPage>, 'nextCursor'> & {
  nextCursor: Cursor | null;
};

/** What a webhook handler receives, after transport concerns are stripped. */
export const WebhookRequest = z.object({
  method: z.string(),
  url: z.string(),
  headers: z.record(z.string(), z.string()),
  rawBody: z.string(),
});
export type WebhookRequest = z.infer<typeof WebhookRequest>;

export const WebhookResult = z.object({
  /** The provider confirmed the delivery contains private correspondence during processing. */
  discardPrivateContent: z.literal(true).optional(),
  /** The verified channel metadata excludes this channel from the configured source. */
  discardUnselectedChannel: z.literal(true).optional(),
  /** Slack resolved the signed channel ID to a selected public channel. */
  confirmedSlackChannel: z.literal(true).optional(),
  pieceStore: z.record(z.string(), z.unknown()).optional(),
  fragments: z.array(IdentityFragment),
  activities: z.array(ActivityEvent),
  presence: z.array(PresenceSignal).optional(),
  attendance: z.array(AttendanceObservation).max(1000).optional(),
  events: z.array(CommunityEvent).optional(),
  threads: z.array(ThreadFact).optional(),
  crmAssertions: z.array(CrmAssertion).max(200).optional(),
  /** As on a backfill page: labels, never observations. */
  labels: z.array(LabelAssertion).optional(),
  /** Counters for the delivery's run, as on a backfill page. */
  stats: z.record(z.string(), z.number()).optional(),
  /** Provider event id for `inbound_events` dedupe, when the payload carries one. */
  providerEventId: z.string().optional(),
  /**
   * A body the transport must return verbatim instead of the usual ack. Some
   * providers prove ownership of the endpoint in-band — Slack's
   * `url_verification` answers with the `challenge` it sent — and only the
   * connector knows the payload's shape, so the handler decides and the HTTP
   * layer obeys. Absent for an ordinary event, which acks 202 and processes
   * asynchronously (ADR 0021).
   */
  response: z
    .object({
      status: z.number().int().min(100).max(599).default(200),
      body: z.string(),
      contentType: z.string().default('text/plain'),
    })
    .optional(),
});
export type WebhookResult = z.infer<typeof WebhookResult>;

export const VerifyResult = z.object({
  ok: z.boolean(),
  message: z.string(),
  details: z.record(z.string(), z.unknown()).default({}),
});
export type VerifyResult = z.infer<typeof VerifyResult>;

/** Server-derived source status. Reasons are codes, never provider diagnostics. */
export const SourceHealth = z.object({
  state: z.enum(['healthy', 'no_recent_data', 'attention', 'ingesting', 'paused', 'never', 'sink']),
  reason: z
    .enum([
      'email_scope_missing',
      'reconnect_required',
      'disconnected',
      'verify_failed',
      'run_failed',
      'delivery_failed',
      'presence_failed',
      'setup_incomplete',
      'gateway_rotation_pending',
      'gateway_rotation_overdue',
    ])
    .optional(),
  since: z
    .string()
    .optional()
    .describe('When the condition in `reason` began, where that is known.'),
  fix: z
    .object({
      action: z
        .enum([
          'grant_scope',
          'reconnect',
          'verify',
          'replace_token',
          'open_setup',
          'open_log',
          'finish_rotation',
        ])
        .describe(
          'Repair available to this connection. OAuth reconnect/grant_scope requires stored client credentials; pasted tokens use replace_token even when the connector supports OAuth.',
        ),
      scopes: z.array(z.string()).optional(),
    })
    .optional(),
});
export type SourceHealth = z.infer<typeof SourceHealth>;

/** Safe health projection: no config, cursors, payloads or credentials. */
export const ConnectionHealth = z.object({
  health: SourceHealth,
  runs7d: z
    .object({
      total: z.int().nonnegative(),
      failed: z.int().nonnegative(),
      days: z
        .array(
          z.object({
            startedAt: z.iso.datetime(),
            total: z.int().nonnegative(),
            failed: z.int().nonnegative(),
          }),
        )
        .length(7)
        .optional()
        .describe(
          'Seven consecutive 24-hour intervals, oldest first, including empty intervals. Each startedAt is the UTC start of that interval.',
        ),
    })
    .describe(
      'Run groups and failed inbound deliveries over the last seven days, including enrichment provenance siblings.',
    ),
  matching: z
    .object({
      verifiedEmailAccounts: z.int().nonnegative(),
      share: z.number().min(0).max(1).nullable(),
      reason: z.enum(['no_email_scope', 'export_has_no_emails']).optional(),
    })
    .describe(
      'Distinct accounts with a non-redacted verified email; includes staff. Share is null for no accounts, sinks and enrichment. No addresses are returned.',
    ),
  direction: z.enum(['source', 'sink']),
  teamId: z.string().optional(),
  /**
   * A CSV or Slack export source whose files are uploaded from a browser, so
   * it has no Run now (there is no server file to read) and takes uploads.
   */
  browserUpload: z.literal(true).optional(),
  lastVerify: VerifyResult.extend({ checkedAt: z.iso.datetime() }).optional(),
  restartRequired: z
    .string()
    .optional()
    .describe(
      'Why the import cannot resume: its saved position no longer fits this source, so a retry fails again. Restart with run_backfill and cursor: null.',
    ),
  lastRun: z
    .object({
      kind: z.string(),
      status: z.string(),
      startedAt: z.iso.datetime(),
      finishedAt: z.iso.datetime().optional(),
      error: z.string().optional(),
      progress: z
        .object({ done: z.number().nonnegative(), estimated: z.number().nonnegative().optional() })
        .optional(),
    })
    .optional(),
});

// ---------------------------------------------------------------------------
// Context and contract
// ---------------------------------------------------------------------------

/**
 * Caller data cannot be mapped or ingested; retrying the same bytes cannot fix it.
 * Messages must be OCMGR-authored guidance, never payload values or provider text.
 */
export class IngestValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IngestValidationError';
  }
}

/** Safe setup guidance written by OCMGR, never provider bodies, secrets or causes. */
export class ConnectorSetupError extends Error {
  constructor(
    message: string,
    /**
     * Retrying cannot fix it: a file that is not there is still not there a
     * minute later. A queued page fails once instead of retrying for minutes.
     */
    readonly permanent = false,
  ) {
    super(message);
    this.name = 'ConnectorSetupError';
  }
}

/** The source repeated its cursor but the page can still contain new records. */
export class StalledPageError extends Error {
  constructor(
    message: string,
    readonly page: BackfillPage,
  ) {
    super(message);
    this.name = 'StalledPageError';
  }
}

/** A saved position cannot be interpreted against the current source settings. */
export class ConnectorCheckpointError extends Error {
  readonly hint = 'Restart the backfill with run_backfill and cursor: null.';
  constructor(message: string) {
    super(message);
    this.name = 'ConnectorCheckpointError';
  }
}

const MAX_RETRY_MS = 86_400_000;
// Date.parse alone accepts partial values such as "Mon, 1" as dates.
// HTTP dates include a clock and use GMT, even in the older asctime form.
const HTTP_DATE =
  /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [a-z]{3} \d{4}|(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-[a-z]{3}-\d{2}) \d{2}:\d{2}:\d{2} GMT$/i;
const ASCTIME_DATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) [a-z]{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/i;

/** Retry-After is a delay or an HTTP date. Bound it like the queued backfill scheduler. */
export function connectorRetryAfterMs(
  raw: string | number | null | undefined,
  now: number,
): number | null {
  if (raw == null) return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return null;
    if (raw >= MAX_RETRY_MS / 1000) return MAX_RETRY_MS;
    if (raw > 0 && raw < 0.001) return 1;
  }
  const value = String(raw).trim();
  if (/^\d+(?:\.\d+)?$/.test(value)) {
    // Scale the decimal before rounding. Multiplying 2.007 by 1000 in
    // floating point would turn an exact 2007 ms into a 2008 ms delay.
    return Math.min(MAX_RETRY_MS, Math.ceil(Number(`${value}e3`)));
  }
  const asctime = ASCTIME_DATE.test(value);
  if (!asctime && !HTTP_DATE.test(value)) return null;
  const ms = Date.parse(asctime ? `${value} GMT` : value) - now;
  return Number.isFinite(ms) ? Math.max(0, Math.min(MAX_RETRY_MS, ms)) : null;
}

/** A worker should reschedule this page after the vendor's requested wait. */
export class ConnectorRateLimitError extends Error {
  constructor(
    readonly retryAfterSeconds: number,
    /** The source is down and said how long to wait, rather than that we ask too often. */
    readonly unavailable = false,
  ) {
    super('Source rate limit; retry after the requested delay');
    this.name = 'ConnectorRateLimitError';
  }
}

/** Waiting for the workspace's own UTC monthly allowance does not spend a provider retry. */
export class ConnectorMonthlyBudgetError extends ConnectorRateLimitError {
  readonly resetAt: number;
  constructor(now: Date) {
    const resetAt = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
    super(Math.max(1, Math.ceil((resetAt - now.getTime()) / 1000)));
    this.name = 'ConnectorMonthlyBudgetError';
    this.resetAt = resetAt;
  }
}

/** Everything a connector may know about the connection it is running for. */
export interface ConnectorContext<Config = Record<string, unknown>> {
  /** Bounded read-only source-key erasure check. Never persist the returned IDs;
   * the final ingestion transaction still fences a concurrent erasure. */
  erasedIdentityExternalIds?(ids: readonly string[]): Promise<ReadonlySet<string>>;
  /** Read-only lookup scoped to this connection; companion streams must never invent accounts. */
  knownIdentityExternalIds?(ids: readonly string[]): Promise<ReadonlySet<string>>;
  /**
   * Read-only: has this connection ingested an activity of one of `types`
   * through a signed webhook delivery (a `webhook` ingest run) since `since`?
   * A poll uses it to leave to the live path what the live path is already
   * delivering (Slack's history beside the Events API).
   */
  liveActivitySince?(types: readonly string[], since: string): Promise<boolean>;
  /**
   * Read-only: for each `payload.channel`, when the newest activity of one of
   * `types` delivered through a signed webhook since `since` occurred (ISO).
   * A poll that leaves history to the live path moves a channel's high-water
   * no further than what that channel's own deliveries prove.
   */
  liveDeliveriesByChannel?(
    types: readonly string[],
    since: string,
  ): Promise<Readonly<Record<string, string>>>;
  /**
   * Read-only: when the walk this connection's most recent completed ingest
   * finished began (its first page, not the run that reached the end, which for
   * a walk run one page at a time began much later), ISO 8601; absent when
   * none has, and on a page that resumes a cursor. The engine labels a scheduled
   * null-cursor run a poll once there is one. A connector missing its own
   * "walked" mark can start its poll state here instead of repeating a completed
   * walk under the poll label.
   */
  lastCompletedIngestAt?: string;
  /**
   * Read-only: whether the engine records this run as a poll — live to a
   * tag-filtered routing rule — rather than as history (a walk somebody ran,
   * or the first one). Absent outside the engine. A companion stream reading
   * something new to a connection (a Tightknit feed it has no mark for) holds
   * back what predates the chain only when the run is a poll.
   */
  pollRun?: boolean;
  /** Internal per-connection durable state; never supplied through config. */
  pieceStore?: Record<string, unknown>;
  /** Internal: only a persisted delivery already authenticated by the gateway. Never user config. */
  webhookVerified?: boolean;
  deferRateLimits?: boolean;
  connectionId: string;
  /** The `ingest_runs` row every fragment and activity is stamped with. */
  ingestRunId: string;
  config: Config;
  /** Secrets, resolved by the caller through the vault or permitted environment fallbacks. */
  credentials: Readonly<Record<string, string>>;
  /** Injected clock so connectors stay testable. ISO 8601. */
  now(): string;
  /** Wall clock for provider request budgets when now() is an original replay receipt. */
  processingNow?(): string;
  log?(message: string, fields?: Record<string, unknown>): void;
  /**
   * A native connector's own cancellation, or, on a piece connection only, the job's:
   * no job hands its signal to a native connector, where a clean shutdown would
   * read as a failed source. On a piece call it removes a queued waiter at once and
   * kills a running child; see `pieceCancelGraceMs`.
   */
  signal?: AbortSignal;
  /**
   * How long a piece call already running may go on after `signal` fires. Set where
   * a killed call is ambiguous rather than merely repeated: a sink write that
   * finishes in this time is recorded instead of being sent again.
   */
  pieceCancelGraceMs?: number;
  /**
   * Epoch milliseconds after which no further piece call of this job is admitted:
   * what its lease or job expiry leaves, shared by every call it makes. A call
   * past it is refused as local capacity before any request is made.
   */
  pieceAdmissionDeadline?: number;
  /**
   * The durable count of provider calls this connection has spent, for a connector
   * that keeps a request budget. Absent where nothing may be written: a dry run,
   * a standalone verify.
   */
  requestCounter?: ConnectorRequestCounter;
}

/**
 * A count that sits outside the piece store's revision fence, so concurrent
 * deliveries never conflict over it and a page's store snapshot cannot overwrite
 * it. A connector adds to it before the call it pays for: a crash after the call
 * loses nothing, and a call that never happens only ever over-counts.
 */
export interface ConnectorRequestCounter {
  /** What is on record, whichever process spent it. */
  read(): Promise<{ period: string; attempts: number } | undefined>;
  /**
   * Add `count` to `period` and return the new total. `floor` is what the caller
   * already knows was spent outside this counter; the total never starts below
   * it. An older period than the one on record changes nothing.
   */
  add(period: string, floor: number, count: number): Promise<number>;
}

/** What an `ingest_runs` row records a backfill of this connector as. */
export type IngestRunKind = 'backfill' | 'webhook' | 'import';

/**
 * What a connector's scheduled walk reads once its first walk has completed.
 *
 * - `incremental`: it reads since a checkpoint of its own (a watermark, a
 *   change feed, a since-date), so what it brings in is what changed since the
 *   last cycle. Its runs are `poll` runs, a live path for tag routing.
 * - `reconciliation`: it re-reads the source from the beginning every cycle (a
 *   daily full walk, with webhooks for liveness), so an old reply first seen on
 *   it — a category newly readable, a reply missed earlier — is history. Its
 *   runs are `backfill` runs, as a walk somebody started by hand is.
 */
export const SCHEDULED_WALKS = ['incremental', 'reconciliation'] as const;
export type ScheduledWalk = (typeof SCHEDULED_WALKS)[number];

/** Metadata sufficient to re-read one labelled event; never a body. */
export interface ActivityBodyRef {
  externalId: string;
  payload: Record<string, unknown>;
  occurredAt: string;
}
/** Optional pagination and child-resource selection for read-only discovery. */
export const DiscoveryOptions = z.strictObject({
  pageSize: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe(
      'Luma event guest rows per page (1–100). Keep the same value when following a cursor. Other connectors reject this option.',
    ),
  resourceId: z
    .string()
    .min(1)
    .max(256)
    .optional()
    .describe('A source resource to inspect, such as a Typeform form or Luma event ID.'),
  page: z
    .number()
    .int()
    .min(1)
    .max(10000)
    .optional()
    .describe('One-based discovery page; defaults to 1.'),
  cursor: z
    .string()
    .min(1)
    .max(2048)
    .optional()
    .describe('Opaque next cursor returned by source discovery, such as a Luma guest page.'),
});
export type DiscoveryOptions = z.infer<typeof DiscoveryOptions>;

/** A public image address, or the bytes where only the credential can read them. */
export type CommunityLogo =
  | {
      url: string;
      /** A second picture to use when the first is missing or is an SVG. */
      fallbackUrl?: string;
      /** The source draws an identicon when no logo is set and does not say which this is. */
      maybeIdenticon?: boolean;
    }
  | { bytes: Uint8Array };

export interface Connector<
  Config = Record<string, unknown>,
  Cursor = unknown,
  Discovery = unknown,
> {
  /** Registry name, e.g. `github`, `slack-export`. */
  readonly name: string;
  /** Source kind every fragment carries; drives survivorship rank. */
  readonly source: SourceKind;
  /**
   * How a run of `backfill` is recorded. A connector reading a one-off file
   * (a Slack export, a CSV) is an `import`; one paging a live API is a
   * `backfill`. Default `backfill`, so callers stop guessing from the name.
   */
  readonly runKind?: IngestRunKind;
  /** Persist native sync checkpoints atomically with each ingested page. */
  readonly durableState?: boolean;
  /** Positioned backfills carry provider-selected parent IDs. External copies need workspace proof. */
  readonly authenticatedPieceCursor?: boolean;
  /** Automatic page-queue polling is separate from durable cursor/state support. */
  readonly polling?: {
    readonly intervalMinutes: number;
    readonly defaultEnabled: boolean;
    /**
     * What a scheduled walk of this connector reads, which is what tag routing
     * labels it. Required, and decided from the connector's own
     * cursor semantics rather than from a list somewhere else.
     */
    readonly walk: ScheduledWalk;
  };
  /** Config fields that bind checkpoints and account IDs to one source population. */
  readonly identityScopeKeys?: readonly string[];
  /** Scope fields which consent may fill once, before a population is pinned. */
  readonly identityScopePinKeys?: readonly string[];
  /** Vault key needed to prepare a native webhook URL (the secret value is never metadata). */
  readonly webhookSecretKey?: string;
  /**
   * Vault key for an independently generated secret carried by the webhook URL.
   * Providers may also sign the body with `webhookSecretKey`; requiring both
   * binds a reusable provider signature to exactly one connection.
   */
  readonly webhookUrlSecretKey?: string;
  readonly setup: ConnectorSetup;
  readonly configSchema: z.ZodType<Config>;
  readonly cursorSchema: z.ZodType<Cursor>;
  /** Resolve missing setup identifiers before create validation, outside transactions.
   * Credentials are supplied explicitly and must never appear in the returned config. */
  resolveSetup?(
    config: Record<string, unknown>,
    credentials: Readonly<Record<string, string>>,
  ): Promise<Record<string, unknown>>;
  /**
   * Why this config must be refused, for a rule that holds on a change but not on
   * what is already stored: a schema refinement would also refuse to read an older
   * config. Runs on every create and update surface, after the config has parsed;
   * `before` is empty on a create.
   */
  configUpdateRefusal?(before: Record<string, unknown>, after: Config): string | undefined;
  /** Resolve explicit choices before persistence. May read files; run outside tenant transactions. */
  prepareConfig?(
    config: Config,
    /** Stored settings for a merge update; absent for create and replace. */
    previous?: Record<string, unknown>,
    /** Explicit fields of a merge update, before defaults and merging; absent for create and replace. */
    patch?: Readonly<Record<string, unknown>>,
  ): Promise<Config>;
  /** Check credentials and reachability without ingesting anything. */
  verify(ctx: ConnectorContext<Config>): Promise<VerifyResult>;
  /** What the source exposes: repos, channels, categories. */
  discover(ctx: ConnectorContext<Config>, options?: DiscoveryOptions): Promise<Discovery>;
  /**
   * The logo the source itself shows for this community, or null when nobody has
   * set one. A vendor's stand-in (a default icon, a sketch) is null too. Throws
   * when the source could not be asked, which is not the same as having none.
   */
  logo?(ctx: ConnectorContext<Config>): Promise<CommunityLogo | null>;
  /** One bounded page; `null` cursor starts from the beginning. */
  backfill(ctx: ConnectorContext<Config>, cursor: Cursor | null): Promise<BackfillPage<Cursor>>;
  /** Explicit evaluation only: re-read the named events, without advancing ingest state. */
  readActivityBodies?(
    ctx: ConnectorContext<Config>,
    events: readonly ActivityBodyRef[],
  ): Promise<Map<string, string>>;
  /** Connectors without a webhook surface leave it undefined. */
  handleWebhook?(ctx: ConnectorContext<Config>, req: WebhookRequest): Promise<WebhookResult>;
  /** Authenticate raw bytes before durable intake; must perform no network I/O. */
  verifyWebhook?(ctx: ConnectorContext<Config>, req: WebhookRequest): void | Promise<void>;
  /** Authenticated, network-free delivery metadata or synchronous provider challenge. */
  webhookIntake?(
    ctx: ConnectorContext<Config>,
    req: WebhookRequest,
  ):
    | Pick<WebhookResult, 'providerEventId' | 'response'>
    | Promise<Pick<WebhookResult, 'providerEventId' | 'response'>>;
}

/**
 * Whether `prepare_connection_webhook` can hand out a URL for this connector:
 * it handles deliveries, and either authenticates them itself with a stored
 * signing secret or is the reviewed secret-URL piece (HubSpot). This is the one
 * definition: `list_connectors.webhook` is this predicate and the preparation
 * refuses whatever it refuses, so a Sources menu that trusts the flag cannot
 * offer a URL the tool then answers `unsupported` for, including for a
 * catalogue-minted piece with a webhook trigger.
 */
export function supportsWebhookSetup(
  connector: Pick<Connector, 'name' | 'handleWebhook' | 'verifyWebhook' | 'webhookSecretKey'>,
): boolean {
  if (typeof connector.handleWebhook !== 'function') return false;
  return (
    connector.name === 'piece:hubspot' ||
    (typeof connector.verifyWebhook === 'function' && !!connector.webhookSecretKey)
  );
}

/** A durable state store does not by itself authorize recurring provider calls. */
export function connectorPollingEnabled(
  connector: Pick<Connector, 'polling'>,
  config: Record<string, unknown>,
): boolean {
  return Boolean(
    connector.polling && (config.enabled ?? connector.polling.defaultEnabled) === true,
  );
}

export function connectorPollIntervalMs(connector: Pick<Connector, 'polling'>): number {
  const minutes = connector.polling?.intervalMinutes;
  if (minutes === undefined || !Number.isFinite(minutes) || minutes < 1)
    throw new Error('Connector does not declare a valid polling interval');
  return minutes * 60000;
}

/** The per-org endpoint returned by Salesforce OAuth, never an arbitrary token destination. */
export const SalesforceInstanceUrl = z
  .string()
  .regex(/^https:\/\/[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*\.salesforce\.com\/?$/i)
  .transform((value) => value.replace(/\/$/, ''));

/**
 * This delivery can never be processed, whatever is repaired or replayed. Its
 * receipt is archived with this message rather than failed with advice to retry.
 */
export class DeliveryIgnoredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeliveryIgnoredError';
  }
}

/**
 * A stored credential a piece cannot be handed.
 *
 * Typed for `SinkTopicError`'s reason: `classifyError` has no case for a bare
 * `Error`, so a connection missing the endpoint its vendor's own action reads
 * would answer `INTERNAL` — exit 1, HTTP 500, "a bug in OCMGR, please report
 * it" — for a connection somebody has to reconnect. It is a `CONFIG` failure
 * beside `SinkConnectionError`, and the message has to say which call fixes it.
 *
 * Only a token exchange can supply a missing `instance_url` for a
 * `piece:salesforce` connection; a migration cannot invent one.
 */
export class PieceCredentialError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PieceCredentialError';
  }
}

/**
 * The shortest gateway secret a piece connection may hold. The
 * secret is the last segment of `/webhooks/piece/<id>/<secret>`, the only
 * credential a HubSpot delivery carries, so an operator-chosen `hubspot` would
 * be guessable. The same floor as a signing key; `openssl rand -hex 32` makes
 * 64 characters. Refused when it is stored and again at the gateway.
 */
export const URL_SECRET_MIN_LENGTH = 32;
export const PIECE_GATEWAY_SECRET_MIN_LENGTH = URL_SECRET_MIN_LENGTH;

/**
 * Whether a connection's deliveries are authenticated by the secret in their
 * URL, so that secret must be at least {@link URL_SECRET_MIN_LENGTH}
 * characters: a connector with `webhookUrlSecretKey`, a piece that receives
 * webhooks, or a generic source with `signature.algorithm: none`. The one rule
 * every surface reads — create/update, the gateway, verify, setup status and
 * webhook preparation.
 */
export function authenticatesByUrlSecret(
  connector: { name: string; handleWebhook?: unknown; webhookUrlSecretKey?: string },
  config: Readonly<Record<string, unknown>>,
): boolean {
  if (connector.webhookUrlSecretKey !== undefined) return connector.handleWebhook !== undefined;
  if (connector.name === 'circle') return connector.handleWebhook !== undefined;
  if (connector.name.startsWith('piece:')) return connector.handleWebhook !== undefined;
  // A generic source that cannot sign is authenticated by its URL alone;
  // a signed one (hmac) and Common Room are not.
  if (connector.name === 'generic') {
    const signature = config.signature;
    return (
      typeof signature === 'object' &&
      signature !== null &&
      (signature as { algorithm?: unknown }).algorithm === 'none'
    );
  }
  return false;
}

/**
 * Whether the gateway accepts a delivery at the secret URL
 * (`/webhooks/<kind>/<id>/<secret>`) for this connection at all: a connector
 * with `webhookUrlSecretKey`, a piece that receives webhooks, and every generic
 * source — a signed one (hmac, the default) too, because a matching path secret
 * is accepted in place of the signature. The gateway refuses that route whenever the
 * stored secret is under {@link URL_SECRET_MIN_LENGTH}. Unlike
 * {@link authenticatesByUrlSecret}, a signed generic source's short secret is
 * not refused when stored: it may be a key the vendor issued, and its signed
 * deliveries keep working.
 */
export function servesSecretUrl(connector: {
  name: string;
  handleWebhook?: unknown;
  webhookUrlSecretKey?: string;
}): boolean {
  if (connector.webhookUrlSecretKey !== undefined) return connector.handleWebhook !== undefined;
  if (connector.name === 'circle') return connector.handleWebhook !== undefined;
  if (connector.name.startsWith('piece:')) return connector.handleWebhook !== undefined;
  return connector.name === 'generic';
}

/** Whether a stored URL secret is present and too short to be one. Never the value. */
export function urlSecretTooShort(secret: string | undefined): boolean {
  return secret !== undefined && secret.length > 0 && secret.length < URL_SECRET_MIN_LENGTH;
}

/**
 * What every surface says about a signed source whose secret is too short for
 * its secret URL: that route is refused, and deliveries must be signed.
 */
export const SHORT_SECRET_URL_SIGNED_MESSAGE =
  `The stored webhook secret is shorter than ${URL_SECRET_MIN_LENGTH} characters, so the ` +
  'secret URL (/webhooks/generic/<id>/<secret>) is refused for this source; deliveries must be ' +
  'signed (x-ocmgr-signature). To use the secret URL, store a random secret with ' +
  '`ocmgr connection update <id> --secret secret=$(openssl rand -hex 32)` and give the vendor ' +
  'the new URL and key.';

/** A connection that signs its deliveries, but whose URL was prepared before it carried a secret. */
export const MISSING_URL_SECRET_MESSAGE =
  'Webhook deliveries to this connection are refused until its webhook URL carries a private ' +
  'secret. Prepare the webhook again, then replace the URL at the source with the new one.';

/** What every surface says about a URL secret that is too short. */
export const SHORT_URL_SECRET_MESSAGE =
  `The stored webhook secret is shorter than ${URL_SECRET_MIN_LENGTH} characters, so the ` +
  'webhook gateway refuses every delivery to this connection. Store a random one with ' +
  '`ocmgr connection update <id> --secret secret=$(openssl rand -hex 32)`. Calendly and ' +
  'Typeform connections re-subscribe to the new URL on their next poll; for any other source, ' +
  'give the vendor the new URL.';
