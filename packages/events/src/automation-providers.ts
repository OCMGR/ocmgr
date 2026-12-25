import { createHmac } from 'node:crypto';
import { egressFetch, readJsonBounded } from '@ocmgr/egress';
import { z } from 'zod';
import { RoutineToken } from './claude-routine.js';
import { DestinationConfigError, type DestinationTypeView } from './destinations.js';

export const claimProviders = ['n8n', 'zapier', 'discourse_workflows'] as const;
export const automationProviders = ['chatgpt_workspace_agent', ...claimProviders] as const;
export const requiresClaim = (provider: string) => claimProviders.some((p) => p === provider);

// Match automationCallback and dispatch retention. Leave a day for automatic retries.
export const CLAIM_DAYS = 14;
export const MANUAL_RETRY_DAYS = CLAIM_DAYS - 1;

export type AutomationProvider = (typeof automationProviders)[number];
export function isAutomation(type: string): type is AutomationProvider {
  return automationProviders.some((p) => p === type);
}
const field = (key: string, label: string, required = true, sensitive = false) => ({
  key,
  label,
  required,
  sensitive,
  type: 'text' as const,
});
const workflow = field('workflow', 'Workflow name');
const reporter = field('reporter_key', 'Dedicated reporting key ID');
const steps = field('steps', 'Steps to report, separated by commas', false);
export const AUTOMATION_TYPES: z.infer<typeof DestinationTypeView>[] = [
  {
    type: 'chatgpt_workspace_agent',
    label: 'ChatGPT workspace agent',
    configFields: [
      workflow,
      field('channel', 'Published API channel ID'),
      { ...field('track', 'Check run status in ChatGPT (beta)', false), type: 'checkbox' },
      field('instructions', 'Instructions', false),
      { ...reporter, required: false },
      steps,
    ],
    credentialFields: [field('token', 'Workspace Agent access token', true, true)],
  },
  {
    type: 'n8n',
    label: 'n8n',
    configFields: [workflow, field('workflow_id', 'n8n workflow ID'), reporter, steps],
    credentialFields: [
      field('endpoint', 'Production webhook URL', true, true),
      field('token', 'Webhook header secret', true, true),
      field('read_key', 'Optional execution read key', false, true),
    ],
  },
  {
    type: 'zapier',
    label: 'Zapier',
    configFields: [workflow, reporter, steps],
    credentialFields: [],
  },
  {
    type: 'discourse_workflows',
    label: 'Discourse Workflows',
    configFields: [workflow, field('workflow_id', 'Discourse workflow ID'), reporter, steps],
    credentialFields: [
      field('endpoint', 'Production webhook URL', true, true),
      field('token', 'Webhook header secret', true, true),
    ],
  },
];
const title = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[\p{L}\p{N} _-]+$/u);
const base = { workflow: title, steps: z.string().max(1600).optional(), reporter_key: z.uuid() };
const settings = {
  chatgpt_workspace_agent: z.strictObject({
    ...base,
    reporter_key: z.uuid().optional(),
    channel: z.string().regex(/^agtch_[A-Za-z0-9_-]{1,120}$/),
    track: z.enum(['true', 'false']).default('false'),
    instructions: z.string().max(4000).optional(),
  }),
  n8n: z.strictObject({ ...base, workflow_id: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/) }),
  zapier: z.strictObject(base),
  discourse_workflows: z.strictObject({ ...base, workflow_id: z.string().regex(/^[0-9]{1,30}$/) }),
};
export const zapTarget = z
  .string()
  .max(1000)
  .regex(
    /^https:\/\/hooks\.zapier\.com\/hooks\/(?:standard|catch)\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/?$(?![\s\S])/,
  );
/** A fixed HTTPS webhook whose path matches the shape the provider publishes. */
const hook = (path: RegExp) =>
  z
    .url({ protocol: /^https$/ })
    .max(2048)
    .refine((s) => {
      // Refinements still run on a string `z.url()` has refused.
      const u = URL.parse(s);
      return (
        u !== null && !u.username && !u.password && !u.hash && !u.search && path.test(u.pathname)
      );
    });
const credentials = {
  chatgpt_workspace_agent: z.strictObject({ token: RoutineToken }),
  n8n: z.strictObject({
    token: RoutineToken,
    endpoint: hook(/^\/webhook\/./),
    read_key: RoutineToken.optional(),
  }),
  zapier: z.strictObject({}),
  // A forum can live in a subfolder, so the published path may have a prefix.
  discourse_workflows: z.strictObject({
    token: RoutineToken,
    endpoint: hook(/^(?:\/[A-Za-z0-9_-]+)*\/workflows\/webhooks\/./),
  }),
};
function refusedFields(group: string, issues: readonly z.core.$ZodIssue[] = []): string[] {
  return [
    ...new Set(
      issues.flatMap((issue) =>
        issue.code === 'unrecognized_keys'
          ? issue.keys.map((key) => `${group}.${key} (unknown)`)
          : [[group, ...issue.path].join('.')],
      ),
    ),
  ];
}
export function providerSettings(provider: AutomationProvider, config: unknown, secrets: unknown) {
  const c = settings[provider].safeParse(config),
    s = credentials[provider].safeParse(secrets ?? {});
  if (!c.success || !s.success) {
    // Names only: a refused value may be a credential in the wrong field.
    const refused = [
      ...refusedFields('config', c.error?.issues),
      ...refusedFields('credentials', s.error?.issues),
    ];
    throw new DestinationConfigError(
      `Invalid automation settings: ${refused.join(', ')}.`,
      'Check the workflow name, provider fields and write-only credentials.',
    );
  }
  const values: Record<string, string> = Object.fromEntries(
    Object.entries(c.data).filter((v): v is [string, string] => typeof v[1] === 'string'),
  );
  const labels = z
    .array(title)
    .max(20)
    .safeParse(values.steps ? values.steps.split(',') : []);
  if (
    !labels.success ||
    (labels.data.length && !values.reporter_key) ||
    (provider === 'chatgpt_workspace_agent' && values.reporter_key && values.track !== 'true')
  )
    throw new DestinationConfigError(
      'Invalid steps or missing reporter.',
      'Use up to 20 short labels, enable tracking and pair a dedicated reporting key.',
    );
  const steps = labels.data.map((label, i) => ({ key: `step_${i + 1}`, label }));
  return { config: values, secrets: s.data as Record<string, string>, steps };
}
export const chatLink = /^https:\/\/chatgpt\.com\/c\/[a-zA-Z0-9_-]{1,128}$(?![\s\S])/;
export type ProviderResult = {
  outcome: 'retry' | 'success' | 'failed';
  code: string | null;
  retryAfter: string | null;
  sessionUrl?: string;
  sessionId?: string;
  providerRun?: string;
};
export type ProviderSend = {
  hookId?: string;
  provider: AutomationProvider;
  config: Record<string, string>;
  secrets: Record<string, string>;
  id: string;
  destination: string;
  text: string;
  topic: string;
  eventId: string;
  memberRef?: string;
  tracking: boolean;
  steps: string[];
  test: boolean;
};
const fetcher = (fetchImpl?: typeof fetch) =>
  fetchImpl ?? egressFetch(undefined, undefined, { kind: 'automation' });
export function agentEndpoint(channel: string) {
  if (!/^agtch_[A-Za-z0-9_-]{1,120}$/.test(channel)) throw new Error('Invalid channel');
  return `https://api.chatgpt.com/v1/workspace_agents/${channel}`;
}
export async function sendProvider(
  input: ProviderSend,
  fetchImpl?: typeof fetch,
): Promise<ProviderResult> {
  const { provider, config, secrets, id, tracking } = input;
  const chat = provider === 'chatgpt_workspace_agent';
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  let url: string;
  if (chat) {
    url = `${agentEndpoint(config.channel ?? '')}/trigger`;
    headers.Authorization = `Bearer ${secrets.token}`;
    headers['Idempotency-Key'] = id;
    if (tracking) headers['OpenAI-Beta'] = 'workspace_agent_runs=v1';
  } else if (provider === 'zapier') {
    if (input.test || !input.hookId || !zapTarget.safeParse(secrets.endpoint).success)
      return { outcome: 'failed', code: 'zap_not_paired', retryAfter: null };
    url = secrets.endpoint ?? '';
  } else {
    url = secrets.endpoint ?? '';
    headers['X-Datum-Secret'] = secrets.token ?? '';
  }
  const body = chat
    ? { input: input.text }
    : {
        id,
        subscription: input.destination,
        topic: input.topic,
        event_id: input.eventId,
        member_ref: input.memberRef,
        event: input.text,
        steps: input.steps,
        test: input.test,
      };
  if (provider === 'zapier' && input.hookId) {
    Object.assign(body, {
      signature: createHmac('sha256', input.hookId)
        .update(
          JSON.stringify([
            id,
            input.destination,
            input.topic,
            input.eventId,
            input.memberRef,
            input.text,
          ]),
        )
        .digest('hex'),
    });
  }
  try {
    const response = await fetcher(fetchImpl)(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return {
        outcome: response.status === 429 || response.status >= 500 ? 'retry' : 'failed',
        code: `http_${response.status}`,
        retryAfter: response.headers.get('retry-after'),
      };
    }
    const accepted: ProviderResult = { outcome: 'success', code: null, retryAfter: null };
    if (provider === 'discourse_workflows') {
      // Discourse answers 200 even when its own limits skip the run. Only the
      // workflow's reply after a claim (or a verified test) shows that it started.
      const reply = z
        .object({ accepted: z.literal(true) })
        .safeParse(
          await readJsonBounded(response, { maxBytes: 16384, timeoutMs: 5000 }).catch(() => null),
        );
      return reply.success ? accepted : { outcome: 'retry', code: 'not_started', retryAfter: '60' };
    }
    if (!chat) {
      void response.body?.cancel().catch(() => undefined);
      return accepted;
    }
    try {
      const result = z
        .object({ conversation_url: z.unknown(), agent_trigger_run_id: z.unknown() })
        .parse(await readJsonBounded(response, { maxBytes: 16384, timeoutMs: 5000 }));
      if (
        typeof result.conversation_url === 'string' &&
        chatLink.test(result.conversation_url) &&
        !result.conversation_url.includes(secrets.token ?? '')
      )
        accepted.sessionUrl = result.conversation_url;
      if (
        tracking &&
        typeof result.agent_trigger_run_id === 'string' &&
        /^apirun_[A-Za-z0-9_-]{1,160}$/.test(result.agent_trigger_run_id)
      )
        accepted.providerRun = result.agent_trigger_run_id;
    } catch {
      /* Never repeat a successful send to recover missing metadata. */
    }
    return accepted;
  } catch {
    return { outcome: 'retry', code: 'connection_failed', retryAfter: null };
  }
}
export const providerStates = [
  'queued',
  'in_progress',
  'suspended',
  'completed',
  'failed',
  'cancelled',
] as const;
export type ProviderState = (typeof providerStates)[number];
export async function checkProvider(
  provider: string,
  config: Record<string, string>,
  secrets: Record<string, string>,
  id: string,
  fetchImpl?: typeof fetch,
): Promise<ProviderState | 'unavailable' | 'retry'> {
  const chat = provider === 'chatgpt_workspace_agent';
  if (!chat && (provider !== 'n8n' || !secrets.read_key || !/^\d{1,30}$/.test(id)))
    return 'unavailable';
  if (chat && !/^apirun_[a-zA-Z0-9_-]{1,160}$/.test(id)) return 'unavailable';
  try {
    const url = chat
      ? `${agentEndpoint(config.channel ?? '')}/runs/${id}`
      : new URL(`/api/v1/executions/${id}?includeData=false`, secrets.endpoint).href;
    const headers: Record<string, string> = chat
      ? { Authorization: `Bearer ${secrets.token}`, 'OpenAI-Beta': 'workspace_agent_runs=v1' }
      : { 'X-N8N-API-KEY': secrets.read_key ?? '' };
    const res = await fetcher(fetchImpl)(url, {
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      void res.body?.cancel().catch(() => undefined);
      return [401, 403, 404].includes(res.status) ? 'unavailable' : 'retry';
    }
    const data = z
      .object({
        // n8n's public API documents numeric IDs while current releases return strings.
        id: z.union([z.string(), z.number().transform(String)]).optional(),
        workflowId: z.union([z.string(), z.number().transform(String)]).optional(),
        status: z.string(),
      })
      .parse(await readJsonBounded(res, { maxBytes: 32768, timeoutMs: 5000 }));
    if (!chat && (data.workflowId !== config.workflow_id || data.id !== id)) return 'unavailable';
    if (chat) return z.enum(providerStates).safeParse(data.status).data ?? 'retry';
    const states: Record<string, ProviderState> = {
      new: 'queued',
      running: 'in_progress',
      waiting: 'suspended',
      success: 'completed',
      error: 'failed',
      crashed: 'failed',
      canceled: 'cancelled',
    };
    return Object.hasOwn(states, data.status) ? (states[data.status] ?? 'retry') : 'retry';
  } catch {
    return 'retry';
  }
}
