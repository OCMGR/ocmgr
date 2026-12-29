import { FLARUM_SETUP_MESSAGES, sourceSaveGuidance } from '@ocmgr/core';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, Navigate, useParams } from '@tanstack/react-router';
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import { ApiError, api, unwrap } from '../api/client.js';
import { useConnections, useManualSource } from '../api/queries.js';
import { activeWorkspace, useSession } from '../api/session.js';
import {
  type ConnectorSetup,
  useConnector,
  useConnectors,
  usePrepareConnectionWebhook,
  useVerifyConnection,
} from '../api/sources.js';
import { hasFileDiagnostics } from '../api/verification.js';
import { setupGuideUrl } from '../lib/docs.js';
import { providerHref } from '../lib/redirect.js';
import { ADD_SINK_PREFIX } from '../lib/sink-mappings.js';
import { categoryLabel, groupsFor, sourceOptions, writesOnly } from '../lib/source-catalogue.js';
import { isShownSource } from '../lib/source-health.js';
import { Field, SearchInput, Select, Textarea, TextInput } from '../ui/Field.js';
import { InlineMarkdown } from '../ui/InlineMarkdown.js';
import {
  CatalogueToolbar,
  IntegrationGrid,
  IntegrationTile,
  prioritize,
} from '../ui/IntegrationCatalogue.js';
import { IntegrationIcon } from '../ui/IntegrationIcon.js';
import { OwnAppSteps, SetupCliFooter, SetupValues } from '../ui/OwnAppSteps.js';
import { Control, cx } from '../ui/primitives.js';
import { PageHeader, usePhone } from '../ui/Shell.js';
import { SourceIcon } from '../ui/SourceIcon.js';
import { StatusDot } from '../ui/StatusDot.js';
import { ConnectionReadiness } from './ConnectionReadiness.js';
import { SlackExportUpload } from './SlackExportUpload.js';
import { HumanSteps, VerifyFacts } from './SourceFacts.js';
import { SourceWebhook } from './SourceWebhook.js';
import './plumbing-mobile.css';
import { Checkbox } from '../ui/Checkbox.js';
import { Disclosure } from '../ui/Disclosure.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { formId, meetupGroup, SETUP_GUIDES, youtubeUploads } from './source-setup-guide.js';
import { TypeformFields } from './TypeformFields.js';
import { VerificationNotice } from './VerificationNotice.js';

class SetupSaveError extends Error {}

function parseSetting(value: string, label: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    // SyntaxError may quote the pasted input.
    throw new SetupSaveError(`Invalid JSON in “${label}”. Check the format and retry.`);
  }
}

/** An enrichment setting that only an MCP server takes; the other providers refuse it. */
const MCP_INPUTS = [
  'clientId',
  'clientSecret',
  'url',
  'tool',
  'argument',
  'mapping',
  'keyKinds',
  'costRank',
  'auth',
];

/** What a setup choice is called on screen, where its stored value is a code. */
const OPTION_LABELS: Record<string, Record<string, string>> = {
  'enrichment.provider': { pdl: 'People Data Labs', apollo: 'Apollo', mcp: 'MCP server' },
  'enrichment.auth': {
    secret: 'Bearer token',
    oauth2: 'OAuth with your own client',
    cimd: 'OAuth with Datum’s client',
    none: 'None (server on this machine only)',
  },
  'flarum.authMode': {
    'access-token': 'Account-settings access token',
    'api-key': 'Operator-provisioned API key',
  },
  'tightknit.selection': {
    journeys: 'Journeys and milestones',
    awards: 'Awards',
    registrations: 'Event registrations',
    all: 'All of these',
  },
  'tightknit.stalledAfterDays': {
    '7': '7 days',
    '14': '14 days',
    '30': '30 days',
    '60': '60 days',
    '90': '90 days',
  },
};
export const optionLabel = (kind: string, name: string, option: string) =>
  OPTION_LABELS[`${kind}.${name}`]?.[option] ?? option;

// Stable starting order for the grid. Additional registry entries follow in
// their original order, including connectors in newly introduced categories.
const sourceOrder = [
  'slack',
  'github',
  'discord',
  'discourse',
  'piece:hubspot',
  'piece:zoom',
  'teams',
  'piece:reddit',
  'piece:youtube',
  'piece:calendly',
  'meetup',
  'luma',
  'piece:posthog',
  'piece:typeform',
  'generic',
  'csv',
  'commonroom',
  'enrichment',
  'stackoverflow',
  'dev',
  'circle',
];

export function SourceConnect({ kind }: { kind?: string } = {}) {
  const phone = usePhone();
  const catalogue = useConnectors();
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('');
  const rows = (catalogue.data?.connectors ?? []).filter((r) => !writesOnly(r));
  const groups = groupsFor(rows);
  const connections = useConnections();
  const manual = useManualSource(connections.data?.connections);
  const connected = new Set(
    (connections.data?.connections ?? [])
      .filter(
        (c) =>
          isShownSource(c) &&
          // Records added by hand, and a source nobody finished setting up, connect nothing.
          c.source !== 'self' &&
          !manual(c) &&
          !['setup_incomplete', 'reconnect_required', 'disconnected'].includes(
            c.health?.reason ?? '',
          ),
      )
      .map((c) => c.connector ?? c.kind),
  );
  const selected = rows.find((c) => c.kind === kind);
  const activeCategory = selected?.category ?? category;
  const options = sourceOptions(rows, connected);
  const matches = prioritize(
    options.filter(
      (c) =>
        (!activeCategory || c.category === categoryLabel(activeCategory)) &&
        [c.kind, c.name, c.description, c.credential, c.category]
          .join(' ')
          .toLowerCase()
          .includes(search.trim().toLowerCase()),
    ),
    kind ? [kind, ...sourceOrder.filter((k) => k !== kind)] : sourceOrder,
  );
  return (
    <>
      <PageHeader
        {...(phone ? { parent: { label: 'Sources', to: '/sources' } } : {})}
        phoneActions={null}
        title="Connect a source"
        summary="Choose where to import people and activity from."
        actions={
          <Link to="/sources" className="text-base text-muted">
            Cancel
          </Link>
        }
      />
      {phone && (
        <div className="px-4 pt-3">
          <h1 className="text-title-m font-semibold">Connect a source</h1>
          <p className="mt-1 text-base text-muted">
            Where your community talks, builds or signs up
          </p>
        </div>
      )}
      <div className="flex min-h-0 grow overflow-hidden">
        {!phone ? (
          <div
            className={cx(
              'min-w-0 overflow-y-auto px-7 py-6',
              kind
                ? 'hidden w-[38%] max-w-[454px] shrink-0 border-r border-rule bg-panel xl:block'
                : 'grow',
            )}
          >
            {kind ? (
              <div className="mb-5 flex items-center justify-between gap-2">
                <h2 className="text-row font-semibold">
                  {selected ? categoryLabel(selected.category) : 'Sources'} · {matches.length}
                </h2>
                <Link to="/sources/connect" className="text-base font-medium text-accent-text">
                  ← All sources
                </Link>
              </div>
            ) : (
              <CatalogueToolbar
                area="sources"
                groups={[
                  { key: '', label: 'All', count: rows.length },
                  ...groups.map(([key, label]) => ({
                    key,
                    label,
                    count: rows.filter((c) => c.category === key).length,
                  })),
                ]}
                category={category}
                onCategory={setCategory}
                search={search}
                onSearch={setSearch}
              />
            )}
            <ErrorLine>{catalogue.error?.message}</ErrorLine>
            {catalogue.isPending && <p className="text-muted">Loading sources…</p>}
            <IntegrationGrid single={!!kind}>
              {matches.map((item) => (
                <IntegrationTile
                  key={item.kind}
                  item={item}
                  selected={kind === item.kind}
                  compact={!!kind}
                  filtered={!!activeCategory}
                />
              ))}
            </IntegrationGrid>
            {!matches.length && !!rows.length && (
              <p className="text-base text-muted">No sources match this search.</p>
            )}
          </div>
        ) : (
          !kind && (
            <div className="min-w-0 flex-1 overflow-y-auto px-4 py-5">
              <div className="mb-6 flex flex-wrap items-center gap-2 border-b border-rule pb-5">
                <SearchInput
                  label="Search connectors"
                  placeholder="Find a tool"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  className="mb-2 w-full max-md:h-search-m max-md:rounded-sheet max-md:border-0 max-md:bg-wash"
                />
              </div>
              <ErrorLine>{catalogue.error?.message}</ErrorLine>
              {catalogue.isPending && <p className="text-muted">Loading sources…</p>}
              {!category && !search && (
                <h2 className="mb-2 text-section-m font-semibold">Suggested</h2>
              )}
              {category && (
                <button
                  type="button"
                  className="mb-3 text-base text-accent-text"
                  onClick={() => setCategory('')}
                >
                  ‹ All categories
                </button>
              )}
              {groups
                .filter(([key]) => !category || category === key)
                .map(([key, label]) => {
                  const matches = rows.filter(
                    (r) =>
                      r.category === key &&
                      (category ||
                        search ||
                        ['slack', 'github', 'discourse', 'piece:hubspot', 'piece:zoom'].includes(
                          r.kind,
                        )) &&
                      `${r.name} ${r.kind} ${r.description}`
                        .toLowerCase()
                        .includes(search.toLowerCase()),
                  );
                  return (
                    matches.length > 0 && (
                      <section key={key} aria-label={label}>
                        <h2
                          className={cx(
                            'mb-3 text-base font-semibold text-ink',
                            !category && !search && 'hidden',
                          )}
                        >
                          {label}{' '}
                          <span className="text-fine font-normal text-muted">
                            · {matches.length}
                          </span>
                        </h2>
                        <div className="flex flex-col">
                          {matches.map((r) => (
                            <Link
                              key={r.kind}
                              to="/sources/connect/$kind"
                              params={{ kind: r.kind }}
                              className="flex min-h-need-m items-center gap-3 border-b border-rule py-3 source-picker-card"
                            >
                              <IntegrationIcon kind={r.kind} size={24} />
                              <div className="min-w-0 grow">
                                <h3 className="truncate text-row font-medium">{r.name}</h3>
                                <p
                                  className="mt-0.5 truncate text-base text-muted"
                                  title={r.description}
                                >
                                  {r.description}
                                </p>
                              </div>
                              <span className="text-muted" aria-hidden="true">
                                ›
                              </span>
                            </Link>
                          ))}
                        </div>
                      </section>
                    )
                  );
                })}
              {!search && !category && (
                <section aria-label="Browse source categories" className="mt-6">
                  <h2 className="mb-2 text-section-m font-semibold">Browse</h2>
                  {groups.map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setCategory(key)}
                      className="flex min-h-toolbar w-full items-center gap-3 border-b border-rule text-left text-row"
                    >
                      <span className="grow">{label}</span>
                      <span className="text-base text-muted">
                        {rows.filter((r) => r.category === key).length}
                      </span>
                      <span aria-hidden="true" className="text-muted">
                        ›
                      </span>
                    </button>
                  ))}
                </section>
              )}
              {!!rows.length &&
                !rows.some(
                  (r) =>
                    (!category || r.category === category) &&
                    `${r.name} ${r.kind} ${r.description}`
                      .toLowerCase()
                      .includes(search.toLowerCase()),
                ) && <p className="text-base text-muted">No sources match this search.</p>}
            </div>
          )
        )}
        {kind && <SetupPanel key={kind} kind={kind} area="sources" />}
      </div>
    </>
  );
}

export function SourceSetup() {
  const { kind } = useParams({ from: '/sources/connect/$kind' });
  const catalogue = useConnectors();
  // A write-only kind is connected from Destinations; an old link lands there.
  if (writesOnly(catalogue.data?.connectors.find((c) => c.kind === kind)))
    return <Navigate to="/destinations/connect/$kind" params={{ kind }} replace />;
  return <SourceConnect kind={kind} />;
}

/**
 * Connect the account a destination writes through: the sink form's "Connect
 * Amplitude →". The same setup form as a source's, on a page of its own under
 * Destinations, with no source picker beside it.
 */
export function DestinationConnect() {
  const { kind } = useParams({ from: '/destinations/connect/$kind' });
  const catalogue = useConnectors();
  const connector = catalogue.data?.connectors.find((c) => c.kind === kind);
  return (
    <>
      <PageHeader
        parent={{ label: 'Destinations', to: '/destinations' }}
        title={`Connect ${connector?.name ?? kind}`}
        summary="Store the account a destination writes with. Nothing is imported from it."
      />
      <div className="min-h-0 grow overflow-y-auto">
        <div className="mx-auto max-w-[640px] px-6 py-5">
          <SetupPanel kind={kind} area="destinations" />
        </div>
      </div>
    </>
  );
}

function SetupPanel({ kind, area }: { kind: string; area: 'sources' | 'destinations' }) {
  const panel = useRef<HTMLElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the subject is the dependency; the scroll resets when it changes
  useEffect(() => {
    // jsdom has no scrollTo; a panel that cannot scroll has nothing to reset.
    if (typeof panel.current?.scrollTo === 'function') panel.current.scrollTo({ top: 0 });
  }, [kind]);
  const descriptor = useConnector(kind);
  const catalogue = useConnectors();
  const session = useSession();
  const connector = catalogue.data?.connectors.find((c) => c.kind === kind);
  return (
    <aside
      ref={panel}
      aria-label={`Setup ${kind}`}
      className={cx(
        'surface-enter overflow-y-auto',
        area === 'sources'
          ? 'min-w-0 w-full md:w-auto md:grow md:px-4 md:py-2'
          : 'raised rounded-panel bg-ground',
      )}
    >
      <div className="flex items-center justify-between border-b border-rule p-5">
        <div className="flex items-center gap-3">
          <IntegrationIcon kind={kind} size={32} />
          <div>
            <h2 className="text-section font-semibold">Connect {connector?.name ?? kind}</h2>
            <p className="text-fine text-muted">{connector?.credential ?? kind}</p>
          </div>
        </div>
        {area === 'sources' && (
          <Link to="/sources/connect" className="text-fine text-accent-text">
            Back to the picker
          </Link>
        )}
      </div>
      <ErrorLine className="p-5">{descriptor.error?.message}</ErrorLine>
      {descriptor.isPending && <p className="p-5 text-muted">Loading setup…</p>}
      {descriptor.data &&
        !catalogue.isPending &&
        (activeWorkspace(session.data)?.role === 'owner' ? (
          descriptor.data.availability?.available === false ? (
            <div className="flex flex-col gap-3 p-5" role="status">
              <h3 className="text-row font-semibold">Unavailable on this instance</h3>
              <p className="text-base text-muted">{descriptor.data.availability.message}</p>
            </div>
          ) : kind === 'slack-export' ? (
            <SlackExportUpload />
          ) : kind === 'csv' ? (
            <CsvSetupChoice>
              <SetupForm
                key={kind}
                setup={descriptor.data}
                name={connector?.name ?? kind}
                sink={false}
                webhook={false}
                area={area}
              />
            </CsvSetupChoice>
          ) : (
            <SetupForm
              key={kind}
              setup={descriptor.data}
              name={connector?.name ?? kind}
              sink={writesOnly(connector)}
              webhook={connector?.webhook ?? false}
              area={area}
            />
          )
        ) : (
          <p className="p-5 text-base text-muted">
            A workspace owner can connect this {area === 'sources' ? 'source' : 'destination'}.
          </p>
        ))}
    </aside>
  );
}

function SetupForm({
  setup,
  name: initialName,
  sink,
  webhook,
  area,
}: {
  setup: ConnectorSetup;
  name: string;
  sink: boolean;
  webhook: boolean;
  area: 'sources' | 'destinations';
}) {
  const guide = SETUP_GUIDES[setup.kind];
  const [ownAppOpen, setOwnAppOpen] = useState(!setup.instanceApp);
  const savedApp = useRef<'instance' | 'own' | undefined>(undefined);
  const stepInputs = new Set(setup.ownApp?.steps.flatMap((step) => step.inputs ?? []) ?? []);
  // A customer app can also have credentials in Advanced settings (GitHub
  // PAT/PEM, Slack signing secret). Keep independent settings such as the
  // Slack Tightknit key available on both paths.
  const customerOnly = (input: ConnectorSetup['inputs'][number]) =>
    (setup.kind === 'discord' && input.name === 'guildId') ||
    (input.kind === 'secret' &&
      (stepInputs.has(input.name) ||
        setup.kind === 'github' ||
        (setup.kind === 'slack' && input.name === 'signingSecret')));
  const allInputs = [
    ...setup.inputs,
    ...(setup.ownApp?.inputs ?? []).filter(
      (input) => !setup.inputs.some((primary) => primary.name === input.name),
    ),
  ];
  const visibleInputs = ownAppOpen
    ? allInputs
    : setup.inputs.filter((input) => !customerOnly(input));
  const primaryInputs = setup.ownApp ? [...stepInputs] : guide?.primary;
  const [advanced, setAdvanced] = useState(false);
  const [circleCourses, setCircleCourses] = useState(false);
  const circleCourseFields = [
    'headlessAuthToken',
    'headlessMemberId',
    'courseIds',
    'chatAccessCheck',
    'chatEnabled',
  ];
  const baseInputs =
    primaryInputs && !advanced
      ? visibleInputs.filter((input) => input.required || primaryInputs.includes(input.name))
      : visibleInputs;
  const callback = setup.humanSteps.find((step) => step.human_url.endsWith('/callback'))?.human_url;
  const [name, setName] = useState(initialName);
  const [values, setValues] = useState<Record<string, string | boolean>>(
    setup.kind === 'piece:zoom'
      ? { product: 'webinars' }
      : setup.kind === 'flarum'
        ? { authMode: 'access-token' }
        : {},
  );
  const [id, setId] = useState<string>();
  const [storedSecrets, setStoredSecrets] = useState<string[]>([]);
  const saved = useRef<string | undefined>(undefined);
  const prepareWebhook = usePrepareConnectionWebhook(id ?? '');
  /*
   * The config inputs (by descriptor name, nested ones such as
   * `tightknit.enabled` included) this form has stored a value for. Only these
   * are cleared when a later submit leaves them empty: an optional input the
   * form never filled may hold what authorization wrote under the same name —
   * Slack's install pins `teamId`, which is also an input on the form — and a
   * null for it would undo the pin the moment somebody pressed Verify.
   */
  const sent = useRef(new Set<string>());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; save: boolean }>();
  const attempt = useRef(0);
  const [authorization, setAuthorization] = useState<{
    human_url: string;
    what_to_say: string;
    attempt: number;
  }>();
  const verify = useVerifyConnection(setup.kind);
  // Only display approved setup copy here. File imports keep their detailed report.
  const saveIssue = error?.save ? error.message : undefined;
  const issue =
    saveIssue ||
    verify.error?.message ||
    (verify.data && !verify.data.ok && !hasFileDiagnostics(setup.kind)
      ? verify.data.message
      : undefined);
  const canChooseVersion =
    setup.kind === 'flarum' &&
    (issue === FLARUM_SETUP_MESSAGES.hidden || issue === FLARUM_SETUP_MESSAGES.mismatch) &&
    visibleInputs.some((input) => input.name === 'version');
  function chooseVersion() {
    setAdvanced(true);
    requestAnimationFrame(() => document.getElementById('setup-version')?.focus());
  }
  const client = useQueryClient();
  const discordInstance =
    setup.kind === 'discord' &&
    (setup.instanceApp ?? !setup.inputs.some((input) => input.name === 'token')) &&
    (!setup.ownApp || (savedApp.current ? savedApp.current === 'instance' : !ownAppOpen));
  const mcpOAuth =
    setup.kind === 'enrichment' &&
    values.provider === 'mcp' &&
    (values.auth === 'oauth2' || values.auth === 'cimd');
  const oauth =
    mcpOAuth || setup.auth?.kind === 'oauth2' || setup.kind === 'github' || discordInstance;
  /*
   * Authorization leaves a token from an OAuth install or, for GitHub's
   * app-manifest flow, an `app_id`. Check both so a completed GitHub install
   * does not leave the form waiting and polling for a token it will not get.
   */
  const AUTHORIZED = mcpOAuth
    ? ['mcp_tokens']
    : ['accessToken', 'access_token', 'token', 'app_id', 'instance_grant'];
  const connection = useQuery({
    queryKey: ['connection-authorization', id, authorization?.attempt],
    enabled: !!id && !!authorization,
    queryFn: async () => {
      const { status, credentials } = await api
        .GET('/v1/connections/{id}', { params: { path: { id: id as string } } })
        .then(unwrap)
        .catch(() => {
          throw new Error('Could not check authorization. Try again.');
        });
      // Revocation leaves the vault record in place. Reconnect can restore a paused source.
      return (
        status !== 'needs_reauth' &&
        status !== 'disconnected' &&
        credentials.some((key) => AUTHORIZED.includes(key))
      );
    },
    refetchInterval: (query) => (query.state.data ? false : 2000),
  });
  const authorized = connection.data;
  const guidedOAuth = mcpOAuth || (oauth && !setup.ownApp && !!guide?.concise);
  const [manualTokenSaved, setManualTokenSaved] = useState(false);
  const canVerify =
    !oauth ||
    (!mcpOAuth && manualTokenSaved) ||
    !!authorized ||
    (setup.kind === 'meetup' && !!values.accessToken);
  const zoom = setup.kind === 'piece:zoom';
  const typeform = setup.kind === 'piece:typeform';
  const allForms = typeform && values.form_mode === 'all';
  /*
   * Where a token can stand in for the OAuth client pair (Slack's configuration
   * or bot token, Meetup's access token), the descriptor marks the pair
   * optional. The form still asks for both or neither, and for the pair when no
   * token is filled in, so Connect always has credentials to authorize with.
   */
  const tokenInputs = setup.auth?.kind === 'oauth2' ? (setup.auth.tokenInputs ?? []) : [];
  const pairInput = (name: string) =>
    setup.auth?.kind === 'oauth2' &&
    (tokenInputs.length > 0 || !!setup.ownApp) &&
    (name === 'clientId' || name === 'clientSecret');
  const oauthPairRequired = (name: string) =>
    !!values[name === 'clientId' ? 'clientSecret' : 'clientId'] ||
    ((!setup.instanceApp || ownAppOpen) && !tokenInputs.some((token) => !!values[token]));
  // Everything a non-MCP provider would refuse stays off the form and out of the save.
  const notForProvider = (name: string) =>
    setup.kind === 'enrichment' && values.provider !== 'mcp' && MCP_INPUTS.includes(name);
  const inputs = baseInputs
    .filter(
      (input) =>
        !notForProvider(input.name) &&
        !(zoom && input.name === 'product') &&
        !(zoom && values.product === 'events' && input.name === 'webinar_attendance') &&
        !(typeform && input.name === 'form_mode') &&
        !(allForms && ['form_id', 'email_field_ref', 'identity_field'].includes(input.name)) &&
        !(!allForms && input.name === 'form_overrides') &&
        !(setup.kind === 'circle' && !circleCourses && circleCourseFields.includes(input.name)) &&
        (!typeform ||
          advanced ||
          !['form_id', 'email_field_ref', 'identity_field'].includes(input.name)),
    )
    .map((input) =>
      setup.kind === 'discord' && ownAppOpen && ['guildId', 'token'].includes(input.name)
        ? { ...input, required: true }
        : input,
    )
    // Optional in the descriptor for all-form sources, which never reach here with it.
    .map((input) => (typeform && input.name === 'form_id' ? { ...input, required: true } : input))
    .map((input) =>
      setup.kind === 'enrichment' && MCP_INPUTS.slice(2, -1).includes(input.name)
        ? { ...input, required: true }
        : input,
    )
    .map((input) =>
      pairInput(input.name) ? { ...input, required: oauthPairRequired(input.name) } : input,
    );

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const action = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value');
    const instance =
      action === 'connect-instance' || (action !== 'connect' && savedApp.current === 'instance');
    const connect = action === 'connect-instance' || action === 'connect';
    setBusy(true);
    setError(undefined);
    verify.reset();
    try {
      if (setup.ownApp) {
        if (savedApp.current && connect && savedApp.current !== (instance ? 'instance' : 'own'))
          throw new Error(
            'This connection already has an app. Change its app from the connection’s settings.',
          );
        if (!instance && !!values.clientId !== !!values.clientSecret)
          throw new Error('Enter both the OAuth client ID and client secret, or leave both empty.');
        // The instance button bypasses the hidden own-app fields, but still validates config.
        if (
          instance &&
          (!name.trim() ||
            inputs.some(
              (input) =>
                input.required &&
                !(typeform && input.name === 'form_id' && !authorized) &&
                !customerOnly(input) &&
                (values[input.name] === undefined || values[input.name] === ''),
            ))
        )
          throw new Error('Complete the required connection details.');
      }
      if (guidedOAuth && !connect && !canVerify)
        throw new Error('Authorize this connection before verifying access.');
      if (typeform && !allForms && !connect && !values.form_id)
        throw new Error('Choose a form before verifying access.');
      // Credentials live only in this form and this POST, never in a query key,
      // a mutation's cached variables, local storage, or a navigation URL.
      let connectionId = saved.current;
      const config: Record<string, unknown> = {};
      /*
       * The form's own inputs left empty after it stored them: a later submit
       * removes them from what is stored, and nothing else (`sent` above), so
       * what authorization wrote beside them — Slack's `teamId` pin and
       * `botUserId`, GitHub's `installation_id` and `slug` — survives.
       */
      const cleared: string[] = [];
      const filled: [string, unknown][] = [];
      const credentials: Record<string, string> = {};
      const place = (into: Record<string, unknown>, name: string, value: unknown) => {
        // Descriptor names may address one nested option, such as tightknit.enabled.
        const [root, leaf, extra] = name.split('.');
        if (
          !root ||
          extra ||
          [root, leaf].some((k) => k && ['__proto__', 'constructor', 'prototype'].includes(k))
        )
          throw new Error('Invalid setup input path');
        if (leaf)
          into[root] = {
            ...(into[root] as Record<string, unknown> | undefined),
            [leaf]: value,
          };
        else into[root] = value;
      };
      for (const input of allInputs) {
        if (
          setup.ownApp &&
          (instance || (setup.instanceApp && !ownAppOpen && savedApp.current !== 'own')) &&
          customerOnly(input)
        )
          continue;
        if (setup.kind === 'circle' && !circleCourses && circleCourseFields.includes(input.name))
          continue;
        const value = notForProvider(input.name) ? undefined : values[input.name];
        if (value === undefined || value === '') {
          if (input.kind !== 'secret' && sent.current.has(input.name)) cleared.push(input.name);
          continue;
        }
        if (input.kind === 'secret') credentials[input.name] = String(value);
        else {
          const parsed =
            setup.kind === 'piece:typeform' && input.name === 'form_id'
              ? formId(String(value))
              : setup.kind === 'meetup' && input.name === 'urlname'
                ? meetupGroup(String(value))
                : setup.kind === 'piece:youtube' && input.name === 'uploads_playlist'
                  ? youtubeUploads(String(value))
                  : ((setup.kind === 'stackoverflow' && input.name === 'tags') ||
                        (setup.kind === 'enrichment' && input.name === 'keyKinds')) &&
                      !String(value).trim().startsWith('[')
                    ? String(value)
                        .split(/[\s,]+/)
                        .filter(Boolean)
                    : setup.kind === 'stackoverflow' && input.name === 'fromdate'
                      ? Math.floor(Date.parse(`${value}Z`) / 1000)
                      : setup.kind === 'generic' &&
                          input.name === 'mapping' &&
                          !/^[{"]/.test(String(value).trim())
                        ? // The name of a mapping in the catalogue.
                          String(value).trim()
                        : input.kind === 'json'
                          ? parseSetting(String(value), input.label)
                          : value;
          place(config, input.name, parsed);
          filled.push([input.name, parsed]);
        }
      }
      if (setup.ownApp?.customerApp) {
        config.app = instance ? 'instance' : 'customer';
        filled.push(['app', config.app]);
      }
      if (setup.kind === 'circle' && !circleCourses) {
        if (sent.current.has('courseIds')) {
          config.courseIds = [];
          filled.push(['courseIds', []]);
        }
        if (sent.current.has('headlessMemberId')) cleared.push('headlessMemberId');
        if (sent.current.has('chatAccessCheck')) cleared.push('chatAccessCheck');
        if (sent.current.has('chatEnabled')) {
          config.chatEnabled = false;
          filled.push(['chatEnabled', false]);
        }
      }
      const writeFailure = (err: unknown): never => {
        // The save can fail during token discovery, before verification runs.
        // Never display the response, hint or details of a credential-bearing write.
        if (err instanceof ApiError && err.code === 'USAGE') {
          const message = sourceSaveGuidance(setup.kind, err.message);
          if (message) throw new SetupSaveError(message);
        }
        if (Object.keys(credentials).length || !hasFileDiagnostics(setup.kind))
          throw new SetupSaveError(
            'Could not save the source. Check the settings and credentials and retry.',
          );
        throw err;
      };
      if (!connectionId) {
        const created = await api
          .POST('/v1/connections', {
            body: { kind: setup.kind, name, config, credentials },
          })
          .then(unwrap)
          .catch(writeFailure);
        connectionId = created.id;
        saved.current = created.id;
        if (setup.ownApp) savedApp.current = instance ? 'instance' : 'own';
        setId(created.id);
        setStoredSecrets(created.credentials ?? []);
        setValues((previous) =>
          Object.fromEntries(
            Object.entries(previous).filter(
              ([key]) => !allInputs.some((i) => i.name === key && i.kind === 'secret'),
            ),
          ),
        );
      } else {
        /*
         * Send the whole config with `replace`. A recursive merge would retain
         * keys removed from a JSON setting while the form shows them gone. On a
         * trusted generic source, a stale email mapping could keep producing
         * verified addresses that merge people automatically. Start from stored
         * config, including authorization's keys, remove what the form cleared,
         * and replace each submitted value whole; nested inputs replace one leaf.
         */
        const { config: stored, credentials: names } = await api
          .GET('/v1/connections/{id}', { params: { path: { id: connectionId } } })
          .then(unwrap)
          .catch(() => {
            throw new SetupSaveError('Could not load the saved settings. Try again.');
          });
        const next: Record<string, unknown> = { ...stored };
        // Both belong to the engine. Compare them in expectedConfig, but only
        // reconnect may consume the status recorded when authorization was lost.
        delete next.connector;
        delete next._reauthPriorStatus;
        // The server may have defaulted MCP settings the form never sent.
        for (const key of MCP_INPUTS) if (notForProvider(key)) delete next[key];
        for (const name of cleared) {
          const [root = '', leaf] = name.split('.');
          const parent = next[root];
          if (!leaf) delete next[root];
          else if (typeof parent === 'object' && parent !== null && !Array.isArray(parent)) {
            const rest = { ...(parent as Record<string, unknown>) };
            delete rest[leaf];
            if (Object.keys(rest).length === 0) delete next[root];
            else next[root] = rest;
          }
        }
        for (const [name, value] of filled) place(next, name, value);
        const updated = await api
          .PATCH('/v1/connections/{id}', {
            params: { path: { id: connectionId } },
            body: {
              config: next,
              expectedConfig: stored,
              replace: true,
              ...(Object.keys(credentials).length ? { credentials } : {}),
            },
          })
          .then(unwrap)
          .catch(writeFailure);
        setStoredSecrets(Array.isArray(updated.credentials) ? updated.credentials : (names ?? []));
        for (const name of cleared) sent.current.delete(name);
      }
      setValues((previous) =>
        Object.fromEntries(
          Object.entries(previous).filter(
            ([key]) => !allInputs.some((input) => input.name === key && input.kind === 'secret'),
          ),
        ),
      );
      if (credentials.accessToken || credentials.token || credentials.apiKey)
        setManualTokenSaved(true);
      for (const [name] of filled) sent.current.add(name);
      void Promise.all([
        client.invalidateQueries({ queryKey: ['connections'] }),
        client.invalidateQueries({ queryKey: ['digest'] }),
        client.invalidateQueries({ queryKey: ['setup-status'] }),
      ]);
      if (connect) {
        const next = await api
          .POST('/v1/connections/{id}/connect', {
            params: { path: { id: connectionId } },
            body: {},
          })
          .then(unwrap)
          .catch(() => {
            throw new Error('Could not start authorization. Check the app settings and try again.');
          });
        const href = providerHref(next.human_url, 'connect');
        setAuthorization({
          ...next,
          human_url: href,
          attempt: ++attempt.current,
        });
        window.open(href, '_blank', 'noopener,noreferrer');
      } else {
        try {
          await verify.mutateAsync(connectionId);
        } finally {
          // A rejected refresh during verification can revoke a grant we had already observed.
          if (authorization)
            await client.invalidateQueries({
              queryKey: ['connection-authorization', connectionId],
            });
        }
      }
    } catch (e) {
      setError({
        message: e instanceof Error ? e.message : 'Setup could not be completed.',
        save: e instanceof SetupSaveError,
      });
    } finally {
      setBusy(false);
    }
  }
  const inputDisabled = (input: ConnectorSetup['inputs'][number]) =>
    busy ||
    (savedApp.current === 'instance' && (stepInputs.has(input.name) || customerOnly(input)));
  const renderInput = (input: ConnectorSetup['inputs'][number]) => (
    <Field
      key={input.name}
      hint={input.description && <InlineMarkdown>{input.description}</InlineMarkdown>}
      label={
        <>
          {setup.kind === 'piece:youtube' && input.name === 'uploads_playlist'
            ? 'YouTube channel or uploads playlist'
            : setup.kind === 'meetup' && input.name === 'urlname'
              ? 'Meetup group URL or name'
              : input.label}
          {!input.required && <span className="ml-1 text-muted">(optional)</span>}
        </>
      }
    >
      {input.kind === 'boolean' ? (
        <Select
          id={`setup-${input.name}`}
          value={values[input.name] === undefined ? '' : String(values[input.name])}
          required={input.required}
          disabled={inputDisabled(input)}
          onChange={(e) =>
            setValues((previous) => {
              const next = { ...previous };
              if (e.target.value === '') delete next[input.name];
              else next[input.name] = e.target.value === 'true';
              return next;
            })
          }
        >
          <option value="">Use connector default</option>
          <option value="true">Enabled</option>
          <option value="false">Disabled</option>
        </Select>
      ) : input.options ? (
        <Select
          id={`setup-${input.name}`}
          value={String(values[input.name] ?? '')}
          required={input.required && !id}
          disabled={inputDisabled(input)}
          onChange={(e) => {
            if (setup.kind === 'enrichment' && (input.name === 'auth' || input.name === 'provider'))
              setAuthorization(undefined);
            setValues({ ...values, [input.name]: e.target.value });
          }}
        >
          <option value="">Choose…</option>
          {input.options.map((option) => (
            <option key={option} value={option}>
              {optionLabel(setup.kind, input.name, option)}
            </option>
          ))}
        </Select>
      ) : setup.kind === 'stackoverflow' && ['fromdate', 'pageSize'].includes(input.name) ? (
        <TextInput
          id={`setup-${input.name}`}
          type={input.name === 'fromdate' ? 'datetime-local' : 'number'}
          min={input.name === 'pageSize' ? 1 : '1970-01-01T00:00'}
          max={input.name === 'pageSize' ? 100 : undefined}
          step={input.name === 'pageSize' ? 1 : 60}
          value={String(values[input.name] ?? '')}
          disabled={inputDisabled(input)}
          onChange={(e) => setValues({ ...values, [input.name]: e.target.value })}
        />
      ) : input.kind === 'json' &&
        !(setup.kind === 'stackoverflow' && input.name === 'tags') &&
        setup.kind !== 'enrichment' ? (
        <Textarea
          mono
          rows={4}
          id={`setup-${input.name}`}
          value={String(values[input.name] ?? '')}
          required={input.required && !id}
          disabled={inputDisabled(input)}
          onChange={(e) => setValues({ ...values, [input.name]: e.target.value })}
        />
      ) : (
        <TextInput
          id={`setup-${input.name}`}
          type={input.kind === 'secret' ? 'password' : input.kind === 'url' ? 'url' : 'text'}
          autoComplete={input.kind === 'secret' ? 'new-password' : 'off'}
          value={String(values[input.name] ?? '')}
          placeholder={
            input.kind === 'secret' && storedSecrets.includes(input.name)
              ? 'Stored in the vault'
              : setup.kind === 'piece:youtube' && input.name === 'uploads_playlist'
                ? 'UC… or https://www.youtube.com/channel/UC…'
                : setup.kind === 'meetup' && input.name === 'urlname'
                  ? 'https://www.meetup.com/your-group/'
                  : setup.kind === 'enrichment' && input.name === 'keyKinds'
                    ? 'email, linkedin, domain'
                    : undefined
          }
          required={
            (mcpOAuth &&
              values.auth === 'oauth2' &&
              input.name === 'clientId' &&
              !storedSecrets.includes('clientId')) ||
            (input.required &&
              !id &&
              // The post-authorization picker fills a Typeform's form, so it
              // must not block Connect. Verify still refuses a single-form
              // source with none.
              !(typeform && input.name === 'form_id' && !authorized))
          }
          disabled={inputDisabled(input)}
          onChange={(e) => {
            if (mcpOAuth && ['url', 'clientId', 'clientSecret'].includes(input.name))
              setAuthorization(undefined);
            setValues({ ...values, [input.name]: e.target.value });
          }}
        />
      )}
    </Field>
  );
  const ownSteps = setup.ownApp && (
    <OwnAppSteps
      guide={setup.ownApp}
      connected={!!id && savedApp.current === 'own' && (!oauth || !!authorized || manualTokenSaved)}
      renderInputs={(names) => (
        <>
          {names
            .map((name) => inputs.find((input) => input.name === name))
            .filter((input): input is ConnectorSetup['inputs'][number] => !!input)
            .map(renderInput)}
          <Control
            type="submit"
            data-customer-app
            value={
              !oauth || values.token || values.accessToken || values.apiKey ? 'verify' : 'connect'
            }
            variant="solid"
            disabled={busy || savedApp.current === 'instance'}
            className="self-start"
          >
            {busy
              ? 'Saving…'
              : oauth && (values.token || values.accessToken)
                ? 'Save and verify token'
                : (setup.ownApp?.connectLabel ?? `Save and connect with ${setup.ownApp?.vendor}`)}
          </Control>
        </>
      )}
      afterConnect={
        id && (
          <SourceWebhook
            connection={{ kind: setup.kind, name }}
            state={{ status: prepareWebhook.status, data: prepareWebhook.data }}
            onPrepare={() => void prepareWebhook.run('prepare')}
          />
        )
      }
    />
  );

  return (
    <div className="flex flex-col">
      {setup.kind === 'slack' && (
        <p className="border-b border-rule p-5 text-base">
          To use the OCMGR logo for Slack posts,{' '}
          <a href="/ocmgr-slack.png" download className="text-accent-text">
            download the app icon
          </a>
          . In{' '}
          <a
            href="https://api.slack.com/apps"
            target="_blank"
            rel="noreferrer"
            className="text-accent-text"
          >
            Your Apps
          </a>
          , choose the app for this workspace and upload it under Basic Information → Display
          Information.
        </p>
      )}
      {!guide && !setup.ownApp && (
        <section className="border-b border-rule p-5">
          <h2 className="mb-5 text-section font-semibold">What to do</h2>
          <HumanSteps steps={setup.humanSteps} />
          <p className="mt-6 border-t border-rule pt-4 text-fine text-muted">
            The same steps at a terminal:
          </p>
          <code className="mt-2 block break-all text-fine">
            ocmgr connection setup {setup.kind}
          </code>
        </section>
      )}
      <form
        onSubmit={submit}
        className="flex flex-col gap-4 p-5"
        onKeyDown={(event) => {
          // Enter normally activates the first submit button, even when the
          // owner is typing in the other app's fields. Keep native validation.
          if (
            event.key !== 'Enter' ||
            event.nativeEvent.isComposing ||
            !(event.target instanceof HTMLInputElement) ||
            !setup.instanceApp ||
            !ownAppOpen ||
            savedApp.current === 'instance'
          )
            return;
          const submitter = event.currentTarget.querySelector<HTMLButtonElement>(
            'button[data-customer-app]',
          );
          if (!submitter) return;
          event.preventDefault();
          if (!submitter.disabled) event.currentTarget.requestSubmit(submitter);
        }}
      >
        {setup.ownApp && (
          <>
            {setup.instanceApp && (
              <section
                aria-label={`Connect with ${setup.ownApp.vendor}`}
                className="flex flex-col gap-4 rounded-panel border border-rule p-4"
              >
                <div className="flex items-center gap-3">
                  <SourceIcon decorative kind={setup.kind} name={initialName} size={24} />
                  <h2 className="text-section font-semibold">{initialName}</h2>
                </div>
                <p className="text-base text-muted">
                  {setup.ownApp.instance?.description ?? setup.humanSteps[0]?.what_to_say}
                </p>
                {setup.ownApp.instance && (
                  <div className="rounded-control bg-wash p-3">
                    <SetupValues values={setup.ownApp.instance.values} />
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-3">
                  <Control
                    type="submit"
                    value="connect-instance"
                    formNoValidate
                    variant="solid"
                    disabled={busy || savedApp.current === 'own'}
                  >
                    {busy ? 'Connecting…' : `Connect with ${setup.ownApp.vendor}`}
                  </Control>
                  {setup.ownApp.instance && (
                    <p className="text-fine text-muted">{setup.ownApp.instance.note}</p>
                  )}
                </div>
              </section>
            )}
            {setup.instanceApp ? (
              setup.ownApp.customerApp && (
                <section className="rounded-panel border border-rule p-3">
                  <button
                    type="button"
                    aria-expanded={ownAppOpen}
                    onClick={() => setOwnAppOpen(!ownAppOpen)}
                    className="w-full text-left text-base"
                  >
                    <span aria-hidden="true">{ownAppOpen ? '⌄' : '›'} </span>Use your own{' '}
                    {setup.ownApp.vendor} app
                    {setup.ownApp.instance?.disclosure && (
                      <span className="ml-2 text-fine text-muted">
                        {setup.ownApp.instance.disclosure}
                      </span>
                    )}
                  </button>
                  {ownAppOpen && <div className="mt-5">{ownSteps}</div>}
                </section>
              )
            ) : (
              <>
                <p className="text-base text-muted">
                  {setup.ownApp.mode === 'token'
                    ? `Connect ${setup.ownApp.vendor} with a personal access token in ${setup.ownApp.steps.length} steps.`
                    : `This server has no Datum ${setup.ownApp.vendor} app. Create your own in ${setup.ownApp.steps.length} steps, then connect.`}
                </p>
                {ownSteps}
              </>
            )}
          </>
        )}
        <h2 className="text-section font-semibold">Connection details</h2>
        {guide && !setup.ownApp && (
          <>
            <p className="text-base text-muted">{guide.introduction}</p>
            {guide.concise && (
              <a
                href={setupGuideUrl(setup.kind)}
                target="_blank"
                rel="noreferrer"
                className="text-base text-accent-text"
              >
                {initialName} setup guide ↗
              </a>
            )}
            {callback && (
              <Field label="App redirect URL">
                <TextInput readOnly value={callback} onFocus={(event) => event.target.select()} />
              </Field>
            )}
            {!guide.concise && (
              <Disclosure title="Setup guide and links">
                <div>
                  <HumanSteps steps={setup.humanSteps} />
                </div>
              </Disclosure>
            )}
          </>
        )}
        {zoom && (
          <Field
            label="Zoom product"
            hint={
              values.product === 'events'
                ? 'Events, sessions, registrations and attendance. Requires a Zoom Events or Webinars Plus licence.'
                : 'Webinar registrations and attendance. Requires a Pro or higher plan with a webinar licence.'
            }
          >
            <Select
              aria-label="Zoom product"
              value={String(values.product)}
              disabled={busy || !!id}
              onChange={(event) => setValues({ ...values, product: event.target.value })}
            >
              <option value="webinars">Webinars</option>
              <option value="events">Events</option>
            </Select>
          </Field>
        )}
        <Field label="Name">
          <TextInput
            value={name}
            required
            disabled={busy || !!id}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        {typeform && (
          <Field
            label="Forms to import"
            hint="Choose once for this source. All forms includes newly accessible forms; responses stay anonymous until you choose identity fields per form in Settings. A new source has separate history, so importing forms already covered by another source can duplicate their activity."
          >
            <Select
              value={String(values.form_mode ?? 'single')}
              disabled={busy || !!id}
              onChange={(event) =>
                setValues((previous) => ({
                  ...previous,
                  form_mode: event.target.value,
                  form_id: '',
                  email_field_ref: '',
                  identity_field: '',
                  form_overrides: '',
                }))
              }
            >
              <option value="single">One form</option>
              <option value="all">All accessible forms</option>
            </Select>
          </Field>
        )}
        {typeform && !allForms && id && authorized && !advanced && (
          <TypeformFields
            id={id}
            form={String(values.form_id ?? '')}
            email={String(values.email_field_ref ?? '')}
            disabled={busy}
            onForm={(form) =>
              setValues((previous) => ({ ...previous, form_id: form, email_field_ref: '' }))
            }
            onEmail={(email) => setValues((previous) => ({ ...previous, email_field_ref: email }))}
          />
        )}
        {setup.kind === 'circle' && advanced && (
          <Checkbox
            label="Optional Headless access (course results or chat access check)"
            checked={circleCourses}
            disabled={busy}
            onChange={(event) => {
              setCircleCourses(event.target.checked);
              if (!event.target.checked)
                setValues((previous) => ({ ...previous, headlessAuthToken: '' }));
            }}
          />
        )}
        {inputs
          .filter(
            (input) =>
              !stepInputs.has(input.name) ||
              (setup.instanceApp && !ownAppOpen && !customerOnly(input)),
          )
          .map(renderInput)}
        {primaryInputs &&
          visibleInputs.some((input) => !input.required && !primaryInputs.includes(input.name)) && (
            <button
              type="button"
              aria-expanded={advanced}
              onClick={() => setAdvanced(!advanced)}
              className="self-start text-fine text-accent-text"
            >
              {advanced ? 'Hide advanced settings' : 'Advanced settings'}
            </button>
          )}
        {issue ? (
          <VerificationNotice
            message={issue}
            onChooseVersion={canChooseVersion ? chooseVersion : undefined}
          />
        ) : (
          <>
            <p className="text-fine text-muted">
              {visibleInputs.some((input) => input.kind === 'secret')
                ? id
                  ? 'Connection saved. Your credentials are stored securely.'
                  : 'Your credentials are stored securely. Verification checks access without importing data.'
                : id
                  ? 'Connection saved.'
                  : 'Verification checks the source without importing data.'}
            </p>
            <div className="border-t border-rule pt-4">
              <p className="text-base text-muted">
                {guide?.concise
                  ? 'Verify access, then start the import from your source.'
                  : setup.verify.description}
              </p>
            </div>
          </>
        )}
        <div className="flex flex-wrap items-center gap-3">
          {oauth && !setup.ownApp && (
            <Control
              type="submit"
              value="connect"
              variant={guidedOAuth && authorized ? 'outline' : 'solid'}
              disabled={busy}
            >
              {busy
                ? 'Connecting…'
                : guidedOAuth && authorization
                  ? 'Restart authorization'
                  : 'Connect'}
            </Control>
          )}
          <Control
            type="submit"
            value="verify"
            variant={oauth && !(guidedOAuth && canVerify) ? 'outline' : 'solid'}
            disabled={
              busy ||
              ((guidedOAuth || !!setup.ownApp) && !canVerify) ||
              (typeform && !advanced && (!authorized || (!allForms && !values.form_id)))
            }
          >
            {busy ? 'Checking…' : 'Verify'}
          </Control>
          {issue && (
            <span className="text-fine text-muted">
              {saveIssue ? (id ? 'Changes not saved' : 'Connection not saved') : 'Connection saved'}
            </span>
          )}
        </div>
        {authorization && (
          <div className="text-base">
            <p>{authorization.what_to_say}</p>
            <a
              href={authorization.human_url}
              target="_blank"
              rel="noreferrer"
              className="text-accent-text"
            >
              {guidedOAuth ? 'Continue authorization ↗' : 'Open authorization again ↗'}
            </a>
            <p role="status" className="mt-2 text-muted">
              {authorized && <StatusDot tone="healthy" className="mr-1.5 align-middle" />}
              {authorized
                ? 'Authorization is on file. Verify to check access.'
                : 'Waiting for authorization in the other tab…'}
            </p>
          </div>
        )}
        {!issue && (error || connection.error) && (
          // Ink, not red: the red token reports somebody's *data* back to them
          // — a negative number, a source that needs attention. A setup step
          // that did not go through is this app's own failure, and those stay
          // ink (theme.css, "The colour rule").
          <ErrorLine>{error?.message || connection.error?.message}</ErrorLine>
        )}
        {!issue && verify.data && <VerifyFacts result={verify.data} />}
        {/* The current attempt above supersedes the saved check, even during a retry. */}
        {id && (
          <ConnectionReadiness
            id={id}
            sink={sink}
            webhook={webhook}
            showVerifyError={!busy && !error && !verify.data}
          />
        )}
        {id && area === 'destinations' && (
          <Link
            to="/destinations"
            search={{ destination: `${ADD_SINK_PREFIX}${id}` }}
            className="text-base text-accent-text"
          >
            Add a destination through it →
          </Link>
        )}
        {id && area === 'sources' && (
          <Link to="/sources" search={{ open: id }} className="text-base text-accent-text">
            View this source →
          </Link>
        )}
        {setup.ownApp && <SetupCliFooter kind={setup.kind} />}
      </form>
    </div>
  );
}

/**
 * A CSV comes in two ways: uploaded from this browser, which is the only way
 * on a hosted workspace, or read from a file already on the OCMGR server. The
 * second is the server-path form, behind a choice.
 */
function CsvSetupChoice({ children }: { children: ReactNode }) {
  const [serverFile, setServerFile] = useState(false);
  return (
    <div className="flex flex-col">
      <section className="flex flex-col gap-3 border-b border-rule p-5">
        <h2 className="text-section font-semibold">Upload a CSV</h2>
        <p className="text-base text-muted">
          Choose a file on this device, check how its columns map, and import it. The file is read
          in your browser and its rows are sent to Datum.
        </p>
        <Link to="/import" className="self-start text-base text-accent-text">
          Choose a CSV →
        </Link>
      </section>
      <section className="flex flex-col gap-3 p-5">
        <button
          type="button"
          aria-expanded={serverFile}
          onClick={() => setServerFile(!serverFile)}
          className="self-start text-base text-accent-text"
        >
          {serverFile ? 'Hide the server file option' : 'Use a file already on the Datum server'}
        </button>
        {serverFile && (
          <p className="text-fine text-muted">
            For a self-hosted server: copy the file into the server’s import directory first, then
            enter its path.
          </p>
        )}
      </section>
      {serverFile && children}
    </div>
  );
}
