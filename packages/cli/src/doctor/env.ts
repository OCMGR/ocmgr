import { publicUrlOriginProblem } from '@ocmgr/auth';
import { CellSlug, OAUTH_INSTANCE_APP_ENV, OAuthRelayOrigin } from '@ocmgr/connector-oauth';
import { ConnectorBaseUrl, LinksEnvironment, MaxWorkspaces, poolRootUrlFrom } from '@ocmgr/core';
import {
  appBrokerConfigured,
  cellAppProblem,
  HookdeckCellRateSetting,
  HookdeckDeliveryRateSetting,
  HookdeckDeliveryRatesSetting,
  hookdeckGroupRateProblem,
  parseEgressHosts,
} from '@ocmgr/engine';
import { BackfillMaxShare, InboundMaxShare, JobNotifyCoalesceMs } from '@ocmgr/jobs';
import { JudgmentCapCalls, JudgmentModel } from '@ocmgr/judgment';
import { ExploreEnvironment, McpToolsEnvironment } from '@ocmgr/mcp';
import { MAX_EXPORT_INTERVAL_MS } from '@ocmgr/telemetry/config';
import { parseMasterKeys } from '@ocmgr/vault';
/**
 * What `ocmgr` reads from the environment, as one Zod schema.
 *
 * Two callers: `doctor`'s first check, which is the only place the whole set is
 * validated at once, and `doctor --init`, which writes a `.env` holding exactly
 * these keys. Anything the code reads and this file does not name is a variable
 * nobody can discover, so add it here in the same change.
 */
import { z } from 'zod';
import { BarmanCatalogUrl } from '../barman-catalog.js';
import { parseBackupLocation, validBackupEndpoint } from '../commands/backup-location.js';

import { DbPoolSize, PrivateEgressPolicy } from '../runtime-env.js';

export { DbPoolSize, resolveEgressConfig, resolveEgressPolicy } from '../runtime-env.js';

export const DrainSeconds = z.coerce.number().int().min(0).max(30).default(12);

export const ExportTtlHours = z.coerce.number().positive().default(24);

const nonEmpty = (v: string | undefined): boolean => v !== undefined && v !== '';

/** `postgres://…` or `postgresql://…`, parseable, with a host. */
const PostgresUrl = z.string().refine(
  (v) => {
    try {
      const u = new URL(v);
      return (u.protocol === 'postgres:' || u.protocol === 'postgresql:') && u.hostname !== '';
    } catch {
      return false;
    }
  },
  { message: 'must be a postgres:// URL with a host' },
);

/** `smtp://user:pass@host:587`, or `smtps://` for implicit TLS. */
const SmtpUrl = z.string().refine(
  (v) => {
    try {
      const u = new URL(v);
      return (u.protocol === 'smtp:' || u.protocol === 'smtps:') && u.hostname !== '';
    } catch {
      return false;
    }
  },
  { message: 'must be an smtp:// or smtps:// URL with a host' },
);

const Uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, {
  message: 'must be a uuid',
});

/**
 * `k2:<base64 32 bytes>,k1:<base64 32 bytes>`, newest first (ADR 0015).
 * Validated by the same parser used by the vault at runtime.
 */
const MasterKeys = z.string().refine(
  (value) => {
    try {
      parseMasterKeys(value);
      return true;
    } catch {
      return false;
    }
  },
  { message: 'must be unique `id:<base64 32 bytes>` entries, comma-separated, newest first' },
);

/**
 * Every optional value is `.optional()` *after* an empty string is dropped: an
 * exported-but-empty variable is a variable that is not set, and the same rule
 * `credentialsFor` applies to connector secrets.
 */
export const EnvSchema = z.object({
  OCMGR_METRICS_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  OCMGR_METRICS_DB_GAUGES: z
    .enum(['on', 'off'])
    .optional()
    .describe(
      'off disables only datum.outbound.pending, datum.outbound.oldest_pending, datum.outbound.pending_workspaces, datum.sink.pending, datum.sink.oldest_pending, datum.db.recovery, datum.db.primary.start_time, datum.db.replication.standbys, datum.db.replication.lag, datum.db.size, datum.db.table.size, datum.db.table.dead_tuples, datum.db.table.vacuum.age, datum.db.wal_bytes, datum.db.max_wal_bytes, datum.db.archive_lag, datum.db.archive_pending_segments, datum.db.archive_failed, datum.db.archive_failures_delta, datum.db.archive_failures_since_success, datum.db.base_backup.age, datum.db.base_backup.failed, datum.db.dump.age, datum.db.restore.wal_bytes and datum.db.restore.replay_projected. Existing queue, inbound, lock, transaction and connection gauges and all histograms remain enabled. Unset/on follows metrics enablement; restart the worker after changing it.',
    ),
  OCMGR_BARMAN_CATALOG_URL: BarmanCatalogUrl.optional(),
  OCMGR_WAL_REPLAY_BYTES_PER_SECOND: z.coerce
    .number()
    .positive()
    .optional()
    .describe(
      'WAL replay rate in bytes per second for datum.db.restore.replay_projected. Defaults to 12700000 (12.7 MB/s). Requires OCMGR_BARMAN_CATALOG_URL. The estimate excludes backup transfer, startup and verification.',
    ),
  OCMGR_METRICS_HOST: z.string().optional(),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.url().optional(),
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: z.url().optional(),
  OTEL_TRACES_EXPORTER: z.enum(['otlp', 'none']).optional(),
  OTEL_METRICS_EXPORTER: z.enum(['otlp', 'none']).optional(),
  OTEL_TRACES_SAMPLER: z.enum(['parentbased_traceidratio', 'always_on', 'always_off']).optional(),
  OTEL_TRACES_SAMPLER_ARG: z.coerce.number().min(0).max(1).optional(),
  OCMGR_TRACE_SLOW_MS: z.coerce.number().min(0).optional(),
  OCMGR_WORKFLOWS: z.enum(['off', 'on']).optional(),
  OCMGR_ATTENTION_ALERTS: z.enum(['off', 'on']).optional(),
  OCMGR_WORKFLOW_TRACE_LINKS: z.enum(['off', 'on']).optional(),
  OCMGR_INBOUND_MERGE: z.enum(['off', 'on']).optional(),
  OCMGR_TELEMETRY_SQL: z.enum(['on', 'off']).optional(),
  OTEL_EXPORTER_OTLP_HEADERS: z.string().optional(),
  OTEL_EXPORTER_OTLP_PROTOCOL: z.enum(['http/protobuf']).optional(),
  OTEL_RESOURCE_ATTRIBUTES: z.string().optional(),
  OTEL_METRIC_EXPORT_INTERVAL: z.coerce
    .number()
    .int()
    .positive()
    .max(MAX_EXPORT_INTERVAL_MS)
    .optional(),
  DATABASE_URL: PostgresUrl,
  // Supplied by Fly, never configured as an application override.
  FLY_PROCESS_GROUP: z.string().optional(),
  OCMGR_DRAIN_SECONDS: DrainSeconds.optional(),
  OCMGR_ROLLBACK_OK: z
    .enum(['0', '1'])
    .optional()
    .describe('Set only while running a previous image on purpose.'),
  OCMGR_DB_POOL_SIZE: DbPoolSize.optional(),
  OCMGR_JOB_NOTIFY_COALESCE_MS: JobNotifyCoalesceMs.optional(),
  OCMGR_INBOUND_MAX_SHARE: InboundMaxShare.optional(),
  OCMGR_BACKFILL_MAX_SHARE: BackfillMaxShare.optional(),
  OCMGR_WEBHOOK_RECEIVING: z.coerce
    .number()
    .int()
    .min(1)
    .optional()
    .describe('Webhook requests per API process still receiving their body (default 64).'),
  OCMGR_WEBHOOK_RECEIVING_PER_CLIENT: z.coerce
    .number()
    .int()
    .min(1)
    .optional()
    .describe('Of those, from one client address (default 8).'),
  OCMGR_WEBHOOK_DB_SLOTS: z.coerce
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      'Webhooks doing database work at once per API process (default pool size minus 2 with a floor of 2; always capped at pool size minus 1).',
    ),
  OCMGR_WEBHOOK_DB_WAIT_MS: z.coerce
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      'How long a received webhook waits for a database slot before a 429 (default 1000 ms; the shared intake deadline can end the wait earlier with 503).',
    ),
  OCMGR_WEBHOOK_CONNECTION_CACHE_MS: z.coerce
    .number()
    .int()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER)
    .optional()
    .describe(
      'Webhook verifier input cache TTL in ms (default 30000; 0 disables; at most 1,000 connections). Receipts recheck current credentials and config.',
    ),
  OCMGR_WEBHOOK_ENQUEUE_INFLIGHT: z.coerce
    .number()
    .int()
    .min(1)
    .max(Number.MAX_SAFE_INTEGER)
    .optional()
    .describe(
      'Post-commit webhook enqueues in flight per API process (default 32). At capacity, still respond 202; inbound.sweep recovers unqueued receipts every minute.',
    ),
  OCMGR_WEBHOOK_QUEUE: z.coerce
    .number()
    .int()
    .min(1)
    .optional()
    .describe('Received webhooks that may wait for a database slot (default 512).'),
  OCMGR_DB_PREPARED_DEBUG: z
    .enum(['0', '1'])
    .optional()
    .describe(
      'Print the top named SQL texts, truncated, once the prepared statement cap is reached.',
    ),
  OCMGR_DB_PREPARED_STATEMENTS: z
    .enum(['on', 'off'])
    .optional()
    .describe(
      'off behind a connection pooler in transaction mode; statements are then never named.',
    ),
  OCMGR_OAUTH_RELAY_URL: OAuthRelayOrigin.optional(),
  OCMGR_CELL_SLUG: CellSlug.optional(),
  OCMGR_PUBLIC_URL: z
    .string()
    .refine((value) => publicUrlOriginProblem(value) === null, {
      message: 'must be an HTTP(S) origin without credentials, path, query or fragment',
    })
    .optional(),
  /*
   * No EVENT_LOG_RETENTION_*: those three are read by `deploy/events/retain.sh`
   * inside the `events` compose profile, and by nothing this process can reach.
   * This file is the complete list of what the *code* reads, and a check on a
   * variable no OCMGR process ever looks at reports green about a script it did
   * not run — the script enforces the same bounds itself, and is the only place
   * that can. `test/deploy-contract.test.ts` records the exemption.
   */
  /** Set by the OCMGR control plane on a customer's instance; leave unset when self-hosting. */
  OCMGR_HOSTED: z.enum(['0', '1']).optional(),
  OCMGR_EGRESS_PRIVATE: PrivateEgressPolicy,
  /*
   * Load-test cells only: exact hostnames connected to operator-chosen IP
   * addresses instead of DNS's answer, with Host, SNI and certificate checks
   * unchanged. Its format is checked here; where a map is allowed at all is
   * `egress_private`'s to report, since it spans two keys.
   */
  OCMGR_EGRESS_HOSTS: z
    .string()
    .superRefine((value, ctx) => {
      try {
        parseEgressHosts(value);
      } catch (error) {
        ctx.addIssue({ code: 'custom', message: (error as Error).message });
      }
    })
    .optional(),
  /*
   * Whether queue destination types are offered. Unset, it
   * follows OCMGR_EGRESS_PRIVATE: allowed under allow, refused under deny.
   * `allow` under deny is the operator accepting that queue transports have no
   * egress boundary; `egress_private` reports it.
   */
  OCMGR_QUEUE_DESTINATIONS: z.enum(['allow', 'deny']).optional(),
  OCMGR_ENV_CREDENTIALS: z.enum(['0', '1']).optional(),
  OCMGR_ACTOR: z.string().trim().min(1).max(200).optional(),
  OCMGR_WORKSPACE: Uuid.optional(),
  OCMGR_MAX_WORKSPACES: MaxWorkspaces,
  OCMGR_DEMO_WORKSPACE: Uuid.optional(),
  // Unset: noindex on hosted instances that serve no demo (`noindexFromEnv`).
  OCMGR_NOINDEX: z.enum(['0', '1']).optional(),
  OCMGR_DATA_DIR: z.string().min(1).optional(),
  OCMGR_PIECES_IMAGE_ONLY: z.enum(['0', '1']).optional(),
  OCMGR_PIECES_UNLOCKED: z.enum(['0', '1']).optional(),
  OCMGR_DOCS_DIR: z.string().min(1).optional(),
  OCMGR_IMPORT_DIR: z.string().min(1).optional(),
  /*
   * The compose file's host port for the app. `doctor` reads it only to tell a
   * loopback OCMGR_PUBLIC_URL on a remapped host port from a wrong one.
   */
  OCMGR_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  /*
   * Operator overrides for untrusted import limits.
   * Unset, each is its default (512 columns, 64 MiB, 100,000 entries). The
   * readers apply the same bounds and refuse a bad value at read time.
   */
  OCMGR_CSV_MAX_COLUMNS: z.coerce.number().int().min(1).max(16_384).optional(),
  OCMGR_SLACK_EXPORT_MAX_ENTRY_BYTES: z.coerce
    .number()
    .int()
    .min(1)
    .max(512 * 1024 * 1024)
    .optional(),
  OCMGR_SLACK_EXPORT_MAX_ENTRIES: z.coerce.number().int().min(1).max(1_000_000).optional(),
  OCMGR_EXPORT_DIR: z.string().min(1).optional(),
  OCMGR_EXPORT_TTL_HOURS: ExportTtlHours.optional(),
  ...ExploreEnvironment.partial().shape,
  OCMGR_MCP_WRITE: z.enum(['0', '1']).optional(),
  ...McpToolsEnvironment.shape,
  /** Tracked links and conversion attribution (ADR 0046); off unless `on`. */
  ...LinksEnvironment.shape,
  OCMGR_LINK_POOL_ROOT_URL: z
    .string()
    .refine((value) => value.trim() === '' || poolRootUrlFrom(value) !== null, {
      message: 'must be an http(s) URL with no credentials; the plain root page is served instead',
    })
    .optional()
    .describe('Where the root of a pool domain redirects; a plain page when unset.'),
  TYPESAFE_API_KEY: z.string().min(1).optional(),
  TYPESAFE_JUDGMENT_MODEL: JudgmentModel.optional(),
  OCMGR_JUDGMENT_CAP_CALLS: JudgmentCapCalls.optional(),
  OCMGR_JUDGMENT_FAKE: z
    .enum(['0', '1'])
    .optional()
    .describe('Test-only flag: allows the fake judgment provider for calibration fixtures.'),
  /**
   * What is in front of `serve` (ADR 0024): a hop count, or a comma-separated
   * list of the proxies' addresses and CIDR ranges. Validated here as loosely
   * as that description — `parseTrustProxy` is the real grammar, and
   * `doctor`'s `trusted_proxy` check reports what it made of the value *and*
   * whether it matches the proxy that is actually there, which is the half no
   * schema can see.
   */
  OCMGR_TRUST_PROXY: z
    .string()
    .regex(/^(\d{1,2}|off|false|no|none|[0-9a-fA-F.:/, ]+)$/, {
      message:
        'must be a hop count (`1`), a comma-separated list of IPs/CIDRs, or `off`; see OCMGR_TRUST_PROXY in deploy/.env.example',
    })
    .optional(),
  OCMGR_MASTER_KEYS: MasterKeys.optional(),
  OCMGR_HOOKDECK_API_KEY: z.string().min(1).optional(),
  /** Operator delivery limits applied when a gateway route is prepared. */
  OCMGR_HOOKDECK_CONNECTION_RATE: HookdeckDeliveryRateSetting.optional(),
  OCMGR_HOOKDECK_CONNECTION_RATES: HookdeckDeliveryRatesSetting.optional(),
  /** ADR 0058: one paced gateway destination for the whole cell. */
  OCMGR_HOOKDECK_CELL_RATE: HookdeckCellRateSetting.optional(),
  /**
   * Sign-in (ADR 0012). All optional: an instance reached by API key alone is a
   * supported shape, and `doctor`'s `auth_secret` check reports the absence as
   * skipped rather than failed. The length floor is here as well as in that
   * check so that a value somebody typed is refused at the same moment every
   * other malformed variable is.
   */
  OCMGR_AUTH_SECRET: z
    .string()
    .min(32, { message: 'must be at least 32 characters; `doctor --init` generates one' })
    .optional(),
  SMTP_URL: SmtpUrl.optional(),
  OCMGR_MAIL_FROM: z.string().min(3).optional(),
  /** Where `submit_feedback` emails each submission. Hosted instances set it to OCMGR. */
  OCMGR_FEEDBACK_EMAIL: z.email().optional(),
  GITHUB_OAUTH_CLIENT_ID: z.string().min(1).optional(),
  GITHUB_OAUTH_CLIENT_SECRET: z.string().min(1).optional(),
  /*
   * Self-hosted GitHub Apps use all six settings. Hosted cells delegate
   * signing and the OAuth code exchange to control.
   */
  OCMGR_GITHUB_APP_ID: z
    .string()
    .regex(/^[0-9]+$/)
    .optional(),
  OCMGR_GITHUB_APP_SLUG: z
    .string()
    .regex(/^[a-zA-Z0-9-]+$/)
    .optional(),
  OCMGR_GITHUB_APP_CLIENT_ID: z.string().min(1).optional(),
  OCMGR_GITHUB_APP_CLIENT_SECRET: z.string().min(1).optional(),
  OCMGR_GITHUB_APP_PRIVATE_KEY: z.string().min(1).optional(),
  OCMGR_INTAKE_DB_RETRY_MS: z.coerce
    .number()
    .int()
    .min(0)
    .max(8_000)
    .optional()
    .describe(
      'Whole intake deadline including DB-slot wait (default 6000ms, maximum 8000ms; Slack capped at 2500ms). Zero disables retries with the default deadline.',
    ),
  OCMGR_GITHUB_APP_WEBHOOK_SECRET: z.string().min(1).optional(),
  // The instance's own Slack app (ADR 0026 amendment): all four, or none.
  OCMGR_SLACK_APP_ID: z
    .string()
    .regex(/^A[A-Z0-9]{2,}$/, 'a Slack app ID, A…')
    .optional(),
  OCMGR_SLACK_APP_CLIENT_ID: z.string().min(1).optional(),
  OCMGR_SLACK_APP_CLIENT_SECRET: z.string().min(1).optional(),
  OCMGR_SLACK_APP_SIGNING_SECRET: z.string().min(1).optional(),
  // The instance's own HubSpot app (ADR 0026 amendment): all three, or none.
  OCMGR_HUBSPOT_APP_ID: z
    .string()
    .regex(/^[0-9]+$/, 'a numeric HubSpot app ID')
    .optional(),
  OCMGR_HUBSPOT_APP_CLIENT_ID: z.string().min(1).optional(),
  OCMGR_HUBSPOT_APP_CLIENT_SECRET: z.string().min(1).optional(),
  OCMGR_HUBSPOT_APP_GRANT_KEY: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  // The instance's own Typeform app: both variables, or neither.
  OCMGR_TYPEFORM_APP_CLIENT_ID: z.string().min(1).optional(),
  OCMGR_TYPEFORM_APP_CLIENT_SECRET: z.string().min(1).optional(),
  OCMGR_TYPEFORM_APP_GRANT_KEY: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  // The instance's own Google Sheets app (drive.file only): both variables, or neither.
  OCMGR_GOOGLE_SHEETS_APP_CLIENT_ID: z.string().min(1).optional(),
  OCMGR_GOOGLE_SHEETS_APP_CLIENT_SECRET: z.string().min(1).optional(),
  OCMGR_GOOGLE_SHEETS_APP_GRANT_KEY: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  // The instance's own Calendly app: all three variables, or none.
  OCMGR_CALENDLY_APP_CLIENT_ID: z.string().min(1).optional(),
  OCMGR_CALENDLY_APP_CLIENT_SECRET: z.string().min(1).optional(),
  OCMGR_CALENDLY_APP_WEBHOOK_SIGNING_KEY: z.string().min(1).optional(),
  OCMGR_CALENDLY_APP_GRANT_KEY: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  SLACK_OAUTH_CLIENT_ID: z.string().min(1).optional(),
  SLACK_OAUTH_CLIENT_SECRET: z.string().min(1).optional(),
  GRADUAL_CLIENT_ID: z.string().min(1).optional(),
  GRADUAL_CLIENT_SECRET: z.string().min(1).optional(),
  GRADUAL_WEBHOOK_SECRET: z.string().min(1).optional(),
  VANILLA_API_TOKEN: z.string().min(1).optional(),
  VANILLA_WEBHOOK_SECRET: z.string().min(1).optional(),
  DEV_API_KEY: z.string().min(1).optional(),
  STACKEXCHANGE_KEY: z.string().min(1).optional(),
  MEETUP_ACCESS_TOKEN: z.string().min(1).optional(),
  // Shared Discord bot, resolved only for a verified instance installation.
  OCMGR_DISCORD_APP_ID: z.string().regex(/^\d+$/).optional(),
  OCMGR_DISCORD_APP_CLIENT_SECRET: z.string().min(1).optional(),
  OCMGR_DISCORD_APP_BOT_TOKEN: z.string().min(1).optional(),
  DISCORD_BOT_TOKEN: z.string().min(1).optional(),
  GITHUB_TOKEN: z.string().min(1).optional(),
  SLACK_BOT_TOKEN: z.string().min(1).optional(),
  SLACK_SIGNING_SECRET: z.string().min(1).optional(),
  /**
   * Discourse credentials are a *pair*: a key impersonates the named account,
   * so a key with no username reads as the anonymous user and quietly returns
   * no member list at all. That is a `connection verify` finding rather than an
   * environment one, so this only requires each to be non-empty.
   */
  DISCOURSE_API_KEY: z.string().min(1).optional(),
  DISCOURSE_API_USERNAME: z.string().min(1).optional(),
  DISCOURSE_WEBHOOK_SECRET: z.string().min(1).optional(),
  /**
   * Outbound events (ADR 0017), and only the three the *app* reads.
   *
   * `packages/events`' `outpostConfig` reads the first two;
   * `OUTPOST_POSTGRES_PASSWORD` is read by `ocmgr migrate`, which applies
   * it to the `ocmgr_outpost` role on every boot (migration 0039). A migration
   * cannot know a password, so the boot applies it after migrating.
   * The rest of the `OUTPOST_*` family in
   * `deploy/.env.example` belongs to Outpost's own containers under the
   * `events` compose profile and this process never sees them, so validating
   * them here would be claiming to check something nothing in this codebase can
   * be wrong about.
   *
   * Both optional, because the profile is: an instance with no `OUTPOST_URL`
   * records every event into `outbound_events` and publishes it nowhere, which
   * is what `GET /v1/events` is for. The pair is the thing worth catching —
   * a URL with no key is the one shape where staying quiet leaves an operator
   * believing webhooks are on — and `outpostConfig` throws on it. `doctor`'s
   * `outpost` check reports it as a failure rather than a crash.
   */
  /**
   * Backups (ADR 0014). The public half of an age key pair, and where dumps
   * land — both optional, because an instance that has configured neither is
   * one `doctor` reports as `skipped` rather than broken.
   *
   * The recipient is validated as an age recipient here rather than only at
   * `backup` time: a typo in it is a backup command that refuses every night,
   * and the whole failure mode of a backup is that nobody looks until they need
   * one. The *private* half belongs nowhere near this file, this machine or the
   * dump it decrypts.
   */
  OCMGR_BACKUP_PUBKEY: z
    .string()
    .regex(/^age1[0-9a-z]{50,}$/, {
      message: 'must be an age recipient (`age1pq1…`), the public half from `age-keygen -pq`',
    })
    .optional(),
  OCMGR_BACKUP_DIR: z.string().min(1).optional(),
  /**
   * The off-machine copy, and the credentials for it.
   *
   * The URL is validated here rather than only when the nightly job runs it,
   * for the reason the recipient above is: a backup's failure mode is that
   * nobody looks until they need one, and `s3:/my-bucket` with one slash is a
   * typo that would otherwise be discovered in the worst week of somebody's
   * year. The credentials keep their standard AWS names so the same values
   * work with the `aws` CLI, and are `min(1)` because "set to empty" and
   * "unset" are the same intention and neither is checkable further from here.
   */
  OCMGR_BACKUP_S3_URL: z
    .string()
    .trim()
    .refine((value) => parseBackupLocation(value) !== null, {
      message: 'must be `s3://bucket` or `s3://bucket/prefix` without signing parameters',
    })
    .optional(),
  OCMGR_BACKUP_S3_ENDPOINT: z
    .string()
    .refine(validBackupEndpoint, {
      message: 'must contain an HTTP or HTTPS host and optional path',
    })
    .optional(),
  OCMGR_BACKUP_S3_REGION: z.string().min(1).optional(),
  AWS_ACCESS_KEY_ID: z.string().min(1).optional(),
  AWS_SECRET_ACCESS_KEY: z.string().min(1).optional(),
  AWS_SESSION_TOKEN: z.string().min(1).optional(),
  /** Base64 PKCS#8 Ed25519 private key used only to authenticate new manifests. */
  OCMGR_BACKUP_SIGNING_KEY: z.string().min(1).optional(),
  /** Comma-separated base64 SPKI Ed25519 public keys accepted during restore. */
  OCMGR_BACKUP_VERIFY_KEYS: z.string().min(1).optional(),
  /**
   * The private half, read only by `restore` and `restore-test`. Either the key
   * itself or the path to the file `age-keygen -o` wrote, which is why the
   * shape is not checked beyond being non-empty: a path is not an age key and
   * both are correct here.
   */
  OCMGR_BACKUP_PRIVKEY: z.string().min(1).optional(),
  // Outpost-only configuration, checked here because Compose shares .env.
  SUPERVISOR_RESTART_WORKERS: z
    .string()
    .refine(
      (value) =>
        value
          .split(',')
          .every((name) =>
            ['', 'publishmq', 'deliverymq', 'logmq', 'retrymq'].includes(name.trim()),
          ),
      'must be a comma-separated list of publishmq, deliverymq, logmq, retrymq, or empty',
    )
    .optional(),
  OUTPOST_URL: ConnectorBaseUrl.optional(),
  OUTPOST_API_KEY: z.string().min(1).optional(),
  OUTPOST_POSTGRES_PASSWORD: z.string().min(1).optional(),
  /** Hosted cells: the secret login.ocmgr.com signs its messages to this instance with. */
  OCMGR_POLAR_FORWARD_SECRET: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  /** Hosted cells: the domain login.ocmgr.com shares, for its "continue to" cookie. */
  OCMGR_CELL_COOKIE_DOMAIN: z
    .string()
    .regex(/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/)
    .optional(),
});

export type OcmgrEnv = z.infer<typeof EnvSchema>;

/** The keys the schema knows about, in declaration order. */
export const ENV_KEYS = Object.keys(EnvSchema.shape) as (keyof OcmgrEnv)[];

export interface EnvIssue {
  key: string;
  message: string;
}

export interface EnvReport {
  ok: boolean;
  issues: EnvIssue[];
  /** Which known keys are set, for the human-readable detail line. */
  present: string[];
}

export function checkEnv(env: NodeJS.ProcessEnv = process.env): EnvReport {
  const subject: Record<string, string> = {};
  for (const key of ENV_KEYS) {
    const value = env[key];
    if (nonEmpty(value)) subject[key] = value as string;
  }
  const parsed = EnvSchema.safeParse(subject);
  const issues = (parsed.error?.issues ?? []).map((i) => {
    const key = i.path.join('.') || '(root)';
    // Zod's own wording for a required key is "expected string, received
    // undefined", which reads as a type error rather than as the thing it is.
    const missing = subject[key] === undefined;
    return { key, message: missing ? 'is not set' : i.message };
  });
  const broker = cellAppProblem(subject);
  if (broker) issues.push(broker);
  else if (
    subject.OCMGR_HOSTED === '1' &&
    subject.OCMGR_HUBSPOT_APP_ID &&
    subject.OCMGR_AUTH_SECRET &&
    !appBrokerConfigured(subject)
  )
    issues.push({
      key: 'OCMGR_OAUTH_RELAY_URL',
      message: 'Hosted HubSpot consent requires an HTTPS relay, cell slug and forwarding secret.',
    });
  if (parsed.success && subject.OCMGR_HOOKDECK_CELL_RATE) {
    const problem = hookdeckGroupRateProblem(
      subject.OCMGR_HOOKDECK_CONNECTION_RATE,
      subject.OCMGR_HOOKDECK_CONNECTION_RATES,
    );
    if (problem) issues.push(problem);
  }
  for (const [kind, name, grantKey] of [
    ['piece:google-sheets', 'Google Sheets', 'OCMGR_GOOGLE_SHEETS_APP_GRANT_KEY'],
    ['piece:hubspot', 'HubSpot', 'OCMGR_HUBSPOT_APP_GRANT_KEY'],
    ['piece:typeform', 'Typeform', 'OCMGR_TYPEFORM_APP_GRANT_KEY'],
    ['piece:calendly', 'Calendly', 'OCMGR_CALENDLY_APP_GRANT_KEY'],
  ] as const) {
    const inputs: readonly string[] = OAUTH_INSTANCE_APP_ENV[kind];
    if (!subject[grantKey] && !inputs.some((key) => subject[key] !== undefined)) continue;
    // A separate worker refreshes tokens. Only the API checks Calendly's signatures.
    const required =
      subject[grantKey] && !subject.OCMGR_AUTH_SECRET
        ? inputs.filter((key) => key !== 'OCMGR_CALENDLY_APP_WEBHOOK_SIGNING_KEY')
        : [...inputs, 'OCMGR_AUTH_SECRET'];
    for (const key of required)
      if (!subject[key]?.trim() && !issues.some((issue) => issue.key === key))
        issues.push({ key, message: `is required for the ${name} instance app` });
  }
  if (!!subject.OCMGR_OAUTH_RELAY_URL !== !!subject.OCMGR_CELL_SLUG)
    issues.push({
      key: 'OCMGR_OAUTH_RELAY_URL / OCMGR_CELL_SLUG',
      message: 'must be set together (both or neither)',
    });
  return { ok: issues.length === 0, issues, present: Object.keys(subject) };
}
