/**
 * `ocmgr doctor --init`: write the one `.env` the self-host stack reads.
 *
 * Idempotent, because the droplet installer runs it on every run: a value
 * already in the file is never rewritten, a key the file does not have is
 * added, and a key the file has that this build does not know about is kept
 * verbatim at the end. Re-running it after an upgrade is how new variables
 * arrive with their comments attached.
 */
import { randomBytes } from 'node:crypto';
import { open, readFile, realpath, rename, unlink } from 'node:fs/promises';
import { publicUrlOriginProblem } from '@ocmgr/auth';
import { CliError } from '../errors.js';

/**
 * A step for whoever is driving. ADR 0019's shape, with `human_url` optional:
 * most of these are commands to run rather than vendor pages to click, and an
 * empty string in a URL field is worse than an absent one.
 */
export interface NextStep {
  human_url?: string;
  what_to_say: string;
}

/** One line of the generated file: a comment block, then `KEY=value`. */
interface EnvEntry {
  key: string;
  comment: string;
  /** Written commented-out when there is nothing sensible to default to. */
  value?: string;
  section: string;
}

/**
 * Is `packages/vault` in this build?
 *
 * `--init` generates a real master key when it is, and writes a placeholder
 * with a note when it is not — the alternative, generating one anyway, hands
 * the operator a secret to back up that the installed build cannot use.
 */
export function vaultAvailable(): boolean {
  try {
    import.meta.resolve('@ocmgr/vault');
    return true;
  } catch {
    return false;
  }
}

/** 32 bytes, base64, as ADR 0015 specifies for a master key. */
function masterKey(): string {
  return `k1:${randomBytes(32).toString('base64')}`;
}

/**
 * The six secrets the `events` compose profile will not start without, and
 * the URL the app reaches Outpost at (ADR 0017).
 *
 * Behind `--with-events` rather than unconditional: secrets in a `.env` for
 * containers nobody has started are secrets an operator has to decide
 * whether to back up. `OUTPOST_URL` is set with them, because a key with no URL
 * is the half-configured state and `outpostConfig` refuses the other half.
 */
interface EventsSecrets {
  apiKey: string;
  jwtSecret: string;
  aesSecret: string;
  redisPassword: string;
  rabbitPassword: string;
  postgresPassword: string;
}

export function eventsSecrets(): EventsSecrets {
  return {
    apiKey: randomBytes(32).toString('base64url'),
    jwtSecret: randomBytes(32).toString('base64url'),
    aesSecret: randomBytes(32).toString('base64url'),
    // Redis and RabbitMQ read theirs from a command line and a URL
    // respectively, so base64url rather than base64: no `+`, `/` or `=` to be
    // quoted, escaped or percent-encoded by whichever of the three reads it.
    redisPassword: randomBytes(24).toString('base64url'),
    rabbitPassword: randomBytes(24).toString('base64url'),
    // The `ocmgr_outpost` role's, applied by the *app* container rather
    // than by anything in the profile: migration 0039 creates the role NOLOGIN
    // because a migration cannot know a password, and `ocmgr migrate`
    // applies this one to it on the next boot.
    postgresPassword: randomBytes(24).toString('base64url'),
  };
}

/**
 * The `events` block, always *documented* and only sometimes filled in.
 *
 * Without `--with-events` the keys are still written commented-out with their
 * comments, because a variable an operator cannot discover is a variable they
 * cannot set — the same reason `.env.example` lists them. With it, the six
 * secrets have values and `docker compose --profile events up -d` works.
 */
function eventsEntries(secrets: EventsSecrets | undefined): EnvEntry[] {
  const section = 'Outbound events (the `events` profile)';
  const value = (v: string | undefined): { value?: string } =>
    v === undefined ? {} : { value: v };
  return [
    {
      section,
      key: 'OUTPOST_URL',
      comment:
        'Where the app reaches Outpost. `outpost` is the compose service name, so\nthis is right as it stands inside the stack. Unset, every event is still\nrecorded into outbound_events and published nowhere — which is a supported\nway to run this, not a fault. `doctor`\u2019s outpost check skips when it is\nunset and probes the URL, the key and the tenant when it is not.',
      ...value(secrets === undefined ? undefined : 'http://outpost:3333'),
    },
    {
      section,
      key: 'OUTPOST_API_KEY',
      comment:
        'The admin key, used twice: Outpost is started with it and the app\nauthenticates to Outpost with it. One variable for both, so they cannot\ndrift — a mismatch is a 401 on every publish and no delivery anybody is\nwaiting for.',
      ...value(secrets?.apiKey),
    },
    {
      section,
      key: 'OUTPOST_JWT_SECRET',
      comment:
        'Outpost\u2019s own, for the short-lived URLs into its self-service portal.\nThe app never reads it.',
      ...value(secrets?.jwtSecret),
    },
    {
      section,
      key: 'OUTPOST_AES_SECRET',
      comment:
        'Outpost encrypts each destination\u2019s credentials with this. Losing it\nloses every configured webhook secret; back it up with the database.',
      ...value(secrets?.aesSecret),
    },
    {
      section,
      key: 'OUTPOST_REDIS_PASSWORD',
      comment: 'The profile\u2019s Redis and RabbitMQ. Outpost\u2019s, not ours.',
      ...value(secrets?.redisPassword),
    },
    { section, key: 'OUTPOST_RABBITMQ_PASSWORD', comment: '', ...value(secrets?.rabbitPassword) },
    {
      section,
      key: 'OUTPOST_POSTGRES_PASSWORD',
      comment:
        'What Outpost logs in to the app\u2019s own database as \u2014 the\n`ocmgr_outpost` role, whose whole privilege is USAGE and CREATE on the\n`outpost` schema (migration 0039). It used to be the Postgres superuser,\nwhich gave a third-party container BYPASSRLS over every tenant table.\n\nThe app applies it: `ocmgr migrate` runs ALTER ROLE \u2026 LOGIN PASSWORD\nfrom this variable on every boot, so after writing it here restart the app\ncontainer before starting the `events` profile. Changing it is the same two\nsteps.',
      ...value(secrets?.postgresPassword),
    },
  ];
}

/**
 * The value that signs every session cookie.
 *
 * Generated unconditionally: an instance written without one has no way
 * for a human to sign in at all. 32 bytes, base64url so it needs no quoting in
 * a `.env`.
 */
function authSecret(): string {
  return randomBytes(32).toString('base64url');
}

function password(): string {
  // base64url: no `@`, `:` or `/` to escape when it goes into a URL.
  return randomBytes(24).toString('base64url');
}

/** Parse `KEY=value` assignments; the last assignment of a key wins, as with dotenv. */
export function parseEnvFile(text: string): Map<string, string> {
  return new Map([...envAssignments(text)].map(([key, a]) => [key, a.value]));
}

interface EnvAssignment {
  /**
   * The right-hand side exactly as written: quotes, escapes, a trailing
   * comment, and every line a quoted value runs over.
   *
   * A kept value is written back from this rather than from `value`. Compose
   * reads a `.env` with the quotes meaning something: a single-quoted value is
   * not interpolated and a quoted one may hold ` #`. Writing
   * `SMTP_URL='smtp://u:pa$$w@host'` back unquoted would turn `$$` into `$`
   * when compose reads it, and `KEY="a #b"` into `a` — silently changing a
   * value somebody set.
   */
  raw: string;
  /** What compose reads from it. */
  value: string;
}

/** Where the unescaped closing quote is in `body`, or -1. */
function closingQuote(body: string, quote: string): number {
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '\\') i += 1;
    else if (body[i] === quote) return i;
  }
  return -1;
}

/**
 * Each assignment as compose's dotenv reads it: an optional `export ` before
 * the key, a quoted value that may run over several lines, and — for an
 * unquoted one — a ` #` that starts a comment rather than continuing the value.
 */
function envAssignments(text: string): Map<string, EnvAssignment> {
  const out = new Map<string, EnvAssignment>();
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const trimmed = (lines[i] ?? '').trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    let key = trimmed.slice(0, eq).trim();
    // `export KEY=…` is the same assignment to compose. It is written back
    // as `KEY=…`, the shape the installer's own checks look for.
    key = key.replace(/^export\s+(?=\S)/, '');
    let raw = trimmed.slice(eq + 1).trim();
    const quote = raw[0];
    let value: string | undefined;
    if (quote === '"' || quote === "'") {
      let body = raw.slice(1);
      let end = closingQuote(body, quote);
      let last = i;
      while (end === -1 && last + 1 < lines.length) {
        last += 1;
        body += `\n${lines[last] ?? ''}`;
        end = closingQuote(body, quote);
      }
      if (end !== -1) {
        raw = `${quote}${body}`.trimEnd();
        i = last;
        const inner = body.slice(0, end);
        value =
          quote === "'"
            ? inner.replace(/\\'/g, "'")
            : inner.replace(/\\([abfnrtv\\"])/g, (_, c: string) => {
                const escapes: Record<string, string> = {
                  a: '\x07',
                  b: '\b',
                  f: '\f',
                  n: '\n',
                  r: '\r',
                  t: '\t',
                  v: '\v',
                };
                return escapes[c] ?? c;
              });
      }
    }
    // Unquoted, or a quote never closed: the line, up to a ` #` comment.
    value ??= raw.replace(/\s#.*$/s, '').trimEnd();
    out.set(key, { raw, value });
  }
  return out;
}

export interface InitResult {
  path: string;
  created: boolean;
  /** Keys this run wrote for the first time. */
  added: string[];
  /** Keys already in the file, left exactly as they were. */
  kept: string[];
  /**
   * Keys whose value this run *replaced*, which is the one exception to "never
   * overwrite" and applies to `OCMGR_PUBLIC_URL` alone: `--public-url` may take
   * over the loopback default this command itself wrote, and nothing else.
   */
  replaced: string[];
  /** Keys in the file this build does not know about; preserved verbatim. */
  unknown: string[];
  masterKeys: 'generated' | 'kept' | 'placeholder';
  notes: string[];
  nextSteps: NextStep[];
}

function entries(generated: {
  pgUser: string;
  pgDatabase: string;
  pgPassword: string;
  authSecret: string;
  publicUrl: string;
  masterKeys?: string;
  events?: EventsSecrets;
}): EnvEntry[] {
  // node-postgres uses decodeURI for the database pathname, so reserved path
  // characters (such as a slash in a database name) must remain literal.
  const url = `postgres://${encodeURIComponent(generated.pgUser)}:${encodeURIComponent(generated.pgPassword)}@db:5432/${encodeURI(generated.pgDatabase)}`;
  return [
    {
      section: 'Required',
      key: 'OCMGR_EGRESS_PRIVATE',
      comment:
        'Refuse private-network destinations for connector and webhook requests.\nSet allow only when every workspace is trusted to reach the private network.',
      value: 'deny',
    },
    {
      section: 'Required',
      key: 'DATABASE_URL',
      comment:
        'The Postgres 17 everything talks to. `db` is the compose service name;\nfrom outside the compose network use localhost and the mapped port.',
      // Keep dollar signs in a database path literal when Compose reads this
      // generated assignment, and escape apostrophes inside the single quotes.
      value: `'${url.replaceAll("'", "\\'")}'`,
    },
    {
      section: 'The compose stack',
      key: 'POSTGRES_USER',
      comment:
        'Credentials for the bundled `db` service. Postgres reads these only when\nit first initialises the volume, so changing them later needs an ALTER\nROLE as well as an edit here.',
      value: generated.pgUser,
    },
    {
      section: 'The compose stack',
      key: 'POSTGRES_PASSWORD',
      comment: '',
      value: generated.pgPassword,
    },
    { section: 'The compose stack', key: 'POSTGRES_DB', comment: '', value: generated.pgDatabase },
    {
      section: 'The compose stack',
      key: 'OCMGR_IMAGE',
      comment:
        'The image to run. `ocmgr:local` is what `docker compose build`\nproduces; point this at a registry tag to skip building.',
    },
    {
      section: 'The compose stack',
      key: 'OCMGR_BIND_ADDR',
      comment:
        'Where the app port lands on the host. Loopback by default: set 0.0.0.0\nonly when something else terminates TLS in front of it.',
    },
    { section: 'The compose stack', key: 'OCMGR_PORT', comment: '' },
    {
      section: 'The compose stack',
      key: 'OCMGR_PUBLIC_HOST',
      comment:
        'The DNS name Caddy gets a certificate for under `--profile tls`. It must\nalready resolve to this machine.',
    },
    {
      section: 'The app',
      key: 'OCMGR_PUBLIC_URL',
      comment:
        'The URL this instance is reachable at. `serve` uses it for member links in\nthe Common Room compatibility responses, and `doctor` fetches\nOCMGR_PUBLIC_URL + /healthz to prove the outside world can reach it.\nSign-in and the hosted MCP endpoint derive every cookie origin and OAuth\nidentifier from it. The compose stack answers on port 3000 of the machine\nrunning it, so that is the default; replace it with the URL people type\n(`doctor --init --public-url https://…` writes it) the moment there is one.',
      value: generated.publicUrl,
    },
    {
      section: 'The app',
      key: 'OCMGR_WORKSPACE',
      comment:
        'The workspace tenant commands default to, instead of `--workspace <id>` on\nevery call. `ocmgr workspace create --name "…" --json` prints one.',
    },
    {
      section: 'The app',
      key: 'OCMGR_DATA_DIR',
      comment:
        'Exports, the avatar cache and pre-upgrade dumps. The compose file mounts a\nvolume here and `doctor` checks it is writable.',
      value: '/data',
    },
    {
      section: 'The app',
      key: 'OCMGR_TRUST_PROXY',
      comment:
        'What is in front of `serve` (ADR 0024): `1` for one reverse proxy (the\n`tls` profile\u2019s Caddy, Render, your own nginx), a comma-separated list of\nthe proxies\u2019 IPs/CIDRs when they are fixed, or unset when nothing is.\n\nUnset, no X-Forwarded-For is read at all and every caller shares one\nunauthenticated rate-limit bucket \u2014 so one key-guessing loop answers 429 to\neverybody signing in. Set wrongly, a caller picks its own bucket with a\nheader. `doctor`\u2019s trusted_proxy check makes one request from outside and\nsays which of the two you have.',
    },
    {
      section: 'Signing in',
      key: 'OCMGR_AUTH_SECRET',
      comment:
        'Signs every session cookie (ADR 0012). Generated here; keep it. Changing\nit signs everybody out, which is also how you sign everybody out.\n\nWithout it nobody can sign in and the instance is reachable by API key\nalone — a supported way to run it, and what the web UI will say.',
      value: generated.authSecret,
    },
    {
      section: 'Signing in',
      key: 'SMTP_URL',
      comment:
        'Where magic links are sent: smtp://user:password@host:587, or smtps://\nfor implicit TLS. Without it a link is printed to the server log under a\nbanner — fine for one operator (`docker compose logs app`), no good once\nsomebody who cannot read the logs needs to sign in.',
    },
    {
      section: 'Signing in',
      key: 'OCMGR_MAIL_FROM',
      comment:
        'The envelope sender. Defaults to ocmgr@<host of\nOCMGR_PUBLIC_URL>, which is right when that domain sends mail and\nwrong when it does not.',
    },
    {
      section: 'Signing in',
      key: 'GITHUB_OAUTH_CLIENT_ID',
      comment:
        "Optional 'Sign in with GitHub'. Create an OAuth app at\nhttps://github.com/settings/developers with the callback URL\n<OCMGR_PUBLIC_URL>/auth/callback/github. Nothing to do with\nGITHUB_TOKEN below, which reads a community rather than signing people in.",
    },
    { section: 'Signing in', key: 'GITHUB_OAUTH_CLIENT_SECRET', comment: '' },
    {
      section: 'Signing in',
      key: 'SLACK_OAUTH_CLIENT_ID',
      comment:
        "Optional 'Sign in with Slack'. From the app at https://api.slack.com/apps,\nRedirect URL <OCMGR_PUBLIC_URL>/auth/callback/slack. Again separate\nfrom SLACK_BOT_TOKEN, which is the connector.",
    },
    { section: 'Signing in', key: 'SLACK_OAUTH_CLIENT_SECRET', comment: '' },
    {
      section: 'Connector credentials',
      key: 'GITHUB_TOKEN',
      comment:
        'Secrets never go in a connection’s --config; each connector names the\nvariable it reads (`ocmgr connection setup <kind>`).\n\nGitHub: a token with read:user. Without that scope the run continues but\nreads no profile email addresses.',
    },
    {
      section: 'Connector credentials',
      key: 'SLACK_BOT_TOKEN',
      comment:
        'The xoxb- token from an app installed from deploy/slack-manifest.yaml, for\nthe `slack` connector. `slack-export` reads a ZIP and needs no credential.',
    },
    {
      section: 'Connector credentials',
      key: 'SLACK_SIGNING_SECRET',
      comment: 'Only needed to receive Slack webhooks; ingest and verify do not use it.',
    },
    {
      section: 'Connector credentials',
      key: 'DISCOURSE_API_KEY',
      comment:
        'Discourse: an admin API key (Admin → Advanced → API keys,\nuser level "All users") and the account it acts as. A Discourse key\nimpersonates that account, so a non-admin one still reads topics and posts but\nno member list and no addresses. Both are needed together.',
    },
    { section: 'Connector credentials', key: 'DISCOURSE_API_USERNAME', comment: '' },
    {
      section: 'Connector credentials',
      key: 'DISCOURSE_WEBHOOK_SECRET',
      comment:
        'Only needed to receive Discourse webhooks, and it must match the secret set\non the forum’s webhook; without it a delivery is refused rather than trusted.',
    },
    {
      section: 'MCP',
      key: 'OCMGR_MCP_WRITE',
      comment:
        '`ocmgr mcp` is read-only unless this is exactly "1". The write tools\nare still listed when it is unset, and refuse by naming this switch.',
    },
    {
      section: 'MCP',
      key: 'OCMGR_DOCS_DIR',
      comment:
        'Where the MCP server reads ocmgr://docs/* from. The image sets this\nto its own bundled /app/docs.',
    },
    {
      section: 'MCP',
      key: 'OCMGR_IMPORT_DIR',
      comment:
        'Remote import paths must stay here; defaults to $OCMGR_DATA_DIR/imports or /data/imports.',
    },
    {
      section: 'MCP',
      key: 'OCMGR_EXPORT_DIR',
      comment:
        'Where the MCP export_members tool writes files. Defaults to a temporary\ndirectory; point it inside OCMGR_DATA_DIR to keep exports.',
    },
    {
      section: 'Backups (ADR 0014)',
      key: 'OCMGR_BACKUP_PUBKEY',
      comment:
        'The age recipient `ocmgr backup` encrypts to. Generate the pair with\n`age-keygen -pq` (age 1.3 or later): a post-quantum key, which `doctor`\nrequires. The `age1pq1\u2026` PUBLIC half goes here and the private half belongs\nsomewhere that is neither this machine nor the same backup.\n\nLeft empty rather than generated: a key pair generated here would have its\nprivate half on the machine the backups are of, which is not a backup. Until\nit is set, `ocmgr backup` writes an unencrypted dump and says so, and\n`doctor`\u2019s backup_target check reports the instance as having no second copy.',
    },
    {
      section: 'Backups (ADR 0014)',
      key: 'OCMGR_BACKUP_DIR',
      comment:
        'Where dumps land; defaults to $OCMGR_DATA_DIR/backups. That survives a\ncontainer restart and not a lost host, which is the whole reason ADR 0014\nasks for somewhere else as well.',
    },
    ...eventsEntries(generated.events),
    {
      section: 'Stored credentials',
      key: 'OCMGR_MASTER_KEYS',
      comment:
        generated.masterKeys === undefined
          ? 'Envelope-encryption master keys (ADR 0015), newest first:\n  OCMGR_MASTER_KEYS=k2:<base64 32 bytes>,k1:<base64 32 bytes>\n`packages/vault` does not exist in this build and no column is encrypted,\nso nothing reads this yet and doctor --init has left it empty rather than\nhanding you a secret to back up that nothing uses. When the vault lands,\nre-run `doctor --init` to generate one — and back it up then: losing it\nmeans losing every stored credential.'
          : 'Envelope-encryption master keys (ADR 0015), newest first. Every stored\ncredential is wrapped under the first one. BACK THIS UP SOMEWHERE THAT IS\nNOT THIS MACHINE: losing it loses every credential in the database, and no\nbackup of the database alone can recover them.',
      ...(generated.masterKeys === undefined ? {} : { value: generated.masterKeys }),
    },
  ];
}

function render(
  all: EnvEntry[],
  values: Map<string, string>,
  unknown: Map<string, string>,
): string {
  const lines: string[] = [
    '# ocmgr — the one file the self-host stack reads.',
    '#',
    '# Written by `ocmgr doctor --init`, which is safe to re-run: it adds',
    '# variables it does not find and never rewrites a value you have set.',
    '#',
    '# This file holds secrets. It is gitignored and excluded from the Docker',
    '# build context. Do not commit a filled-in copy.',
  ];
  let section = '';
  for (const entry of all) {
    if (entry.section !== section) {
      section = entry.section;
      lines.push('', `# --- ${section} ${'-'.repeat(Math.max(0, 68 - section.length))}`);
    }
    if (entry.comment !== '') {
      lines.push('');
      for (const line of entry.comment.split('\n')) lines.push(`# ${line}`.trimEnd());
    }
    const value = values.get(entry.key);
    if (value !== undefined) lines.push(`${entry.key}=${value}`);
    else lines.push(`#${entry.key}=`);
  }
  if (unknown.size > 0) {
    lines.push(
      '',
      `# --- Kept from the previous file ${'-'.repeat(37)}`,
      '# Variables this build does not know about. Left exactly as they were.',
    );
    for (const [k, v] of unknown) lines.push(`${k}=${v}`);
  }
  lines.push('');
  return lines.join('\n');
}

/** What the compose stack answers at from the machine running it. */
export const DEFAULT_PUBLIC_URL = 'http://localhost:3000';

/** The health URL next steps name: the configured origin, not a port the stack may not use. */
function healthUrl(publicUrl: string | undefined): string {
  try {
    return `${new URL(publicUrl || DEFAULT_PUBLIC_URL).origin}/healthz`;
  } catch {
    return `${DEFAULT_PUBLIC_URL}/healthz`;
  }
}

export interface InitOptions {
  /** Generate the `events` profile's secrets as well (ADR 0017). */
  withEvents?: boolean;
  /**
   * The URL people will type. Without it the loopback default above is
   * written, which is right for a laptop and for the acceptance workflow, and
   * which `doctor` then proves reachable from inside the container. Left
   * empty, the URL would fail two checks (`cookie_security`, `agent_auth`):
   * the generated auth secret configures sign-in with nowhere to sign in *to*.
   */
  publicUrl?: string;
}

export async function initEnvFile(path: string, options: InitOptions = {}): Promise<InitResult> {
  const publicUrl = options.publicUrl?.trim() || DEFAULT_PUBLIC_URL;
  const problem = publicUrlOriginProblem(publicUrl);
  if (problem) throw new CliError('USAGE', problem);
  if (publicUrl.includes('$'))
    throw new CliError(
      'USAGE',
      'Use a literal HTTP(S) origin for --public-url. Compose expands dollar expressions in the generated file.',
    );
  const existingText = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    // An unreadable key file is not a fresh install. Never replace its secrets.
    throw error;
  });
  const written =
    existingText === null ? new Map<string, EnvAssignment>() : envAssignments(existingText);
  const existing = new Map([...written].map(([key, a]) => [key, a.value]));

  // Compose resolves expressions only when it loads the file. Their eventual
  // values cannot be URL-encoded here, and encoding the expression itself
  // would silently change the password. A single-quoted value is literal.
  if (!existing.get('DATABASE_URL')) {
    for (const key of ['POSTGRES_USER', 'POSTGRES_DB', 'POSTGRES_PASSWORD']) {
      const assignment = written.get(key);
      if (
        assignment &&
        !assignment.raw.startsWith("'") &&
        /\$(?:[A-Za-z_{]|\$)/.test(assignment.value)
      )
        throw new CliError(
          'CONFIG',
          `Cannot reconstruct DATABASE_URL from interpolated ${key}. Set DATABASE_URL explicitly or use literal PostgreSQL settings; the file was not changed.`,
        );
    }
    const database = existing.get('POSTGRES_DB') || 'ocmgr';
    const path = new URL(`postgres://db/${encodeURI(database)}`);
    if (path.search || path.hash || decodeURI(path.pathname.slice(1)) !== database)
      throw new CliError(
        'CONFIG',
        'Cannot reconstruct DATABASE_URL without changing POSTGRES_DB in the connection parser. Set DATABASE_URL explicitly; the file was not changed.',
      );
  }

  const hasVault = vaultAvailable();
  // `DATABASE_URL`'s default embeds the Postgres password, so the two have to
  // be resolved together: a file that already carries `POSTGRES_PASSWORD` but
  // has lost its `DATABASE_URL` would otherwise be handed a *fresh* random
  // password inside the URL while the database still has the old one, and the
  // instance comes up unable to authenticate against itself. Whatever the file
  // already says wins, exactly as it does for every other key.
  const pgPassword = existing.get('POSTGRES_PASSWORD') || password();
  const template = entries({
    pgUser: existing.get('POSTGRES_USER') || 'ocmgr',
    pgDatabase: existing.get('POSTGRES_DB') || 'ocmgr',
    pgPassword,
    authSecret: authSecret(),
    publicUrl,
    ...(hasVault ? { masterKeys: masterKey() } : {}),
    ...(options.withEvents === true ? { events: eventsSecrets() } : {}),
  });
  const known = new Set(template.map((e) => e.key));

  const values = new Map<string, string>();
  const added: string[] = [];
  const kept: string[] = [];
  const replaced: string[] = [];
  /*
   * The one value `--public-url` is allowed to take over.
   *
   * "Never overwrite" is what makes `doctor --init` re-runnable, and it is why
   * `deploy/droplet/install.sh` hands it `--public-url` instead of appending a
   * line. But the loopback default is not a value anybody chose — this command
   * wrote it, precisely so a fresh install is not two failed checks — and
   * leaving it in place would mean `install.sh --domain example.com`, run on a
   * box first installed without one, keeps serving OAuth identifiers and
   * cookie origins for `http://localhost:3000` while Caddy answers on the
   * domain. Both of those fail silently: sign-in loops with nothing in any log
   * and an agent gets an audience nobody accepts. So an explicit `--public-url`
   * replaces the default, and nothing else: a URL that is not the one this
   * command generates is somebody's, and stays.
   */
  const overridablePublicUrl =
    options.publicUrl !== undefined && existing.get('OCMGR_PUBLIC_URL') === DEFAULT_PUBLIC_URL;
  for (const entry of template) {
    const current = existing.get(entry.key);
    if (entry.key === 'OCMGR_PUBLIC_URL' && overridablePublicUrl && entry.value !== undefined) {
      values.set(entry.key, entry.value);
      if (entry.value !== current) replaced.push(entry.key);
      else kept.push(entry.key);
      continue;
    }
    if (current !== undefined && current !== '') {
      values.set(entry.key, written.get(entry.key)?.raw ?? current);
      kept.push(entry.key);
      continue;
    }
    if (entry.value !== undefined) {
      values.set(entry.key, entry.value);
      added.push(entry.key);
    }
  }
  const unknown = new Map(
    [...written].filter(([k]) => !known.has(k)).map(([k, a]) => [k, a.raw] as const),
  );

  // Preserve symlinks used to keep secrets outside the checkout. Replace the
  // target only after its complete replacement is safely on disk: truncating
  // a live .env can lose the only copy of a master key on a failed write.
  const target = await realpath(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return path;
    throw error;
  });
  const temporary = `${target}.${randomBytes(12).toString('hex')}.tmp`;
  const file = await open(temporary, 'wx', 0o600);
  try {
    await file.writeFile(render(template, values, unknown), 'utf8');
    await file.sync();
    await file.close();
    await rename(temporary, target);
  } finally {
    await file.close().catch(() => undefined);
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }

  // Kept entries in values include dotenv quoting and comments for the file.
  const origin = kept.includes('OCMGR_PUBLIC_URL') ? existing.get('OCMGR_PUBLIC_URL') : publicUrl;
  const notes: string[] = [];
  if (!hasVault) {
    notes.push(
      'OCMGR_MASTER_KEYS is left empty: packages/vault does not exist in this build, so nothing encrypts anything yet. Re-run `doctor --init` once it lands and back the generated key up off this machine.',
    );
  } else if (added.includes('OCMGR_MASTER_KEYS')) {
    notes.push(
      'A master key was generated. Back it up somewhere that is not this machine: every stored credential is wrapped under it and a database backup alone cannot recover them.',
    );
  }
  if (added.includes('OUTPOST_API_KEY')) {
    notes.push(
      'The `events` profile\u2019s secrets were generated. Restart the app first (`docker compose -f deploy/docker-compose.yml up -d app`) so `migrate` puts OUTPOST_POSTGRES_PASSWORD on the ocmgr_outpost role, then `docker compose -f deploy/docker-compose.yml --profile events up -d`, then `ocmgr doctor --json` — the outpost check proves the URL, the key, the tenant and that Outpost is not connecting as a superuser.',
    );
  }
  if (added.includes('OCMGR_AUTH_SECRET')) {
    notes.push(
      'A session signing key was generated. Keep it: changing it signs everybody out, and losing it means nobody can sign in until a new one is written and the process restarted.',
    );
  }
  if (kept.length > 0) {
    notes.push(`Left ${kept.length} value(s) already in ${path} untouched.`);
  }
  if (replaced.includes('OCMGR_PUBLIC_URL')) {
    notes.push(
      `OCMGR_PUBLIC_URL was still ${DEFAULT_PUBLIC_URL}, the default this command writes, and is now ${values.get('OCMGR_PUBLIC_URL') ?? ''}. Restart the app so sign-in and the agent authorization server derive their origins from the new one.`,
    );
  }
  if (unknown.size > 0) {
    notes.push(
      `Kept ${unknown.size} variable(s) this build does not know about: ${[...unknown.keys()].join(', ')}.`,
    );
  }

  return {
    path,
    created: existingText === null,
    added,
    kept,
    replaced,
    unknown: [...unknown.keys()],
    masterKeys: kept.includes('OCMGR_MASTER_KEYS')
      ? 'kept'
      : hasVault
        ? 'generated'
        : 'placeholder',
    notes,
    nextSteps: [
      {
        what_to_say: 'Start the stack: docker compose -f deploy/docker-compose.yml up -d',
      },
      {
        what_to_say: `Check it: curl -s ${healthUrl(origin)}, then \`ocmgr doctor --json\` inside the container (docker compose -f deploy/docker-compose.yml exec -T app ocmgr doctor --json).`,
      },
      {
        what_to_say:
          'Create the workspace and an API key: `ocmgr workspace create --name "<community>" --json`, put the id in OCMGR_WORKSPACE, then `ocmgr apikey create --name "first" --scopes read,write --json`. The token is printed once.',
      },
      {
        what_to_say:
          'Give a human the keys: `ocmgr admin user create --email <you@example.com> --json` makes that address an owner of the workspace and prints a sign-in link (.signInUrl). Without SMTP_URL that output is the only copy: it is not emailed or written to the server log. It is a credential, so send it over something private.',
      },
      {
        what_to_say:
          'Before inviting anyone else, set SMTP_URL in this file (smtp://user:password@host:587 at any provider you already use — Google Workspace, Microsoft 365, SES, Postmark, Resend) and restart. Sign-in links and invitations from Settings → Members are emailed only when it is set; without it sign-in links go to the server log, which only you can read, and the owner who sends an invitation is shown its link once, to share privately. `ocmgr doctor` reports the smtp check as skipped until then.',
      },
      {
        human_url:
          'https://github.com/settings/tokens/new?scopes=read:org,read:user,user:email,public_repo&description=ocmgr',
        what_to_say:
          'For the GitHub connector: create a token with read:org, read:user, user:email and public_repo, and put it in GITHUB_TOKEN in this file.',
      },
      {
        human_url: 'https://api.slack.com/apps',
        what_to_say:
          'For the Slack connector: create an app from deploy/slack-manifest.yaml, install it to the workspace, and put the xoxb- token in SLACK_BOT_TOKEN in this file.',
      },
    ],
  };
}
