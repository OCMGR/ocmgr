import { ConnectorCheckpointError } from '@ocmgr/core';
import {
  CustomFieldNotFoundError,
  MigrationStateError,
  migrationCutover,
  migrationRun,
  OrganisationCardCooldownError,
  OrganisationNotFoundError,
  PreviewChangedError,
  RequestRefusedError,
  RoutingRuleNotFoundError,
  SegmentNotFoundError,
  SinkNotFoundError,
  TagNotFoundError,
} from '@ocmgr/engine';
import { publishRecordedEvents, UnpublishedEventRetryError } from '@ocmgr/events';
import { publicError, renderError, TOOL_DEFINITIONS, type ToolContext } from '@ocmgr/mcp';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { cliText } from '../../../packages/cli/src/cli-text.js';
import { toCliError } from '../../../packages/cli/src/errors.js';
import { EVENTS_PAUSED_HINT } from '../../../packages/events/src/recovery.js';
import { toApiError } from '../src/errors.js';
import { restGuidance, restText } from '../src/rest-text.js';

it('renders long unknown property names promptly', () => {
  const name = `a${' '.repeat(16384)}b`;
  const error = z.strictObject({}).safeParse({ [name]: true }).error;
  const start = performance.now();
  const message = toApiError(error).message;
  expect(performance.now() - start).toBeLessThan(500);
  expect(message).toContain(name);
});

it('removes complete asides, including whitespace, and leaves unmatched text alone', () => {
  expect(restText('Try   (--foo) again  (CLI: run) now (ADR 1234 amendment).')).toBe(
    'Try again now.',
  );
  expect(restText('Try   (--foo')).toBe('Try   (--foo');
});

it.each(['Launch (--beta)', 'ocmgr events list', 'list_events (ADR 1234)'])(
  'keeps the name %s in refusals',
  (name) => {
    for (const error of [
      new TagNotFoundError(name),
      new SegmentNotFoundError(name),
      new CustomFieldNotFoundError(name),
      new OrganisationNotFoundError(name),
      new RoutingRuleNotFoundError(name),
      new SinkNotFoundError(name),
      new RequestRefusedError('NOT_FOUND', `No segment ${name} in this workspace.`),
      new RequestRefusedError(
        'CONFLICT',
        `Organisation ${name} is excluded.`,
        'Use restore_organisation.',
      ),
      new OrganisationCardCooldownError('id', name, 30),
    ]) {
      for (const render of [toApiError, publicError, renderError, toCliError])
        expect(render(error).message).toBe(error.message);
    }
  },
);

it('keeps the checkpoint reset argument on every surface', () => {
  const error = new ConnectorCheckpointError('Stale checkpoint');
  for (const render of [renderError, publicError])
    expect(render(error).hint).toContain('run_backfill and cursor: null');
  expect(toApiError(error).hint).toContain('POST /v1/connections/{id}/backfill and cursor: null');
  expect(toCliError(error).hint).toContain('ocmgr ingest <connectionId> --cursor null');
});

it('offers hosted clients Settings and a terminal path for each secret operation', async () => {
  const ctx = { adminEnabled: true, hosted: true } as ToolContext;
  for (const [command, refusal] of [
    [
      'add',
      () =>
        TOOL_DEFINITIONS.add_enterprise_client.handler(ctx, {
          name: 'Gateway',
          enabled: false,
          authMethod: 'client_secret_basic',
          allowedGrants: ['token_exchange'],
        }),
    ],
    [
      'rotate-secret',
      () => TOOL_DEFINITIONS.rotate_enterprise_client_secret.handler(ctx, { id: 'registration' }),
    ],
  ] as const) {
    const error = await refusal().catch((e: unknown) => e);
    for (const render of [publicError, toApiError]) {
      const { message } = render(error);
      expect(message).toContain('Settings → Security → Gateway clients');
      expect(message).toContain(`ocmgr idp client ${command}`);
      expect(message).toContain('at a terminal');
      expect(message).not.toMatch(/enterprise_client|\/ rotate-secret/);
    }
  }
});

it('publishes the base event id for a Common Room delivery', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const error = new UnpublishedEventRetryError(`${id}.commonroom`, new Date(), 'not_published');
  expect(toCliError(error).hint).toContain(`ocmgr events publish --id ${id}`);
  for (const render of [publicError, toApiError]) {
    expect(render(error).hint).toContain(`event_id: "${id}"`);
    expect(render(error).hint).not.toContain('.commonroom');
  }
});

it('keeps the preview conflict and hint across API, MCP and CLI', () => {
  const error = new PreviewChangedError();
  const expected = {
    code: 'CONFLICT',
    message: 'The reviewed selection has changed.',
    hint: 'Preview again before confirming.',
  };
  expect(toApiError(error)).toMatchObject({ ...expected, status: 409 });
  expect(toCliError(error)).toMatchObject({ ...expected, exitCode: 6 });
  expect(publicError(error)).toMatchObject(expected);
  expect(renderError(error)).toEqual(expected);
});

it('renders only the top-level publication hint', () => {
  const errors = [{ message: 'ocmgr events list', hint: 'set_workspace_settings' }];
  const result = restGuidance('publish_events', { paused: true, hint: EVENTS_PAUSED_HINT, errors });
  expect(result).toEqual({
    paused: true,
    hint: EVENTS_PAUSED_HINT,
    errors,
  });
});

it('keeps the preview arguments when delivery has not started', async () => {
  const replies = [null, false, 0, null];
  const preview = await publishRecordedEvents(
    async <T>() => replies.shift() as T,
    'workspace',
    null,
    { dry_run: true },
  );
  expect(restGuidance('publish_events', preview)).toMatchObject({
    hint: expect.stringMatching(/POST \/v1\/events\/publish.*since.*dry_run/),
  });
});

it('points a cutover with a missing rule at the rule list', async () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const rows = [
    [{ status: 'ready' }],
    [{ kind: 'slack', config: {} }],
    { limit: () => [] },
    { limit: () => [] },
    [],
  ];
  const tx = {
    workspaceId: id,
    execute: async () => ({ rows: [{ held: 'exclusive' }] }),
    select: () => ({ from: () => ({ where: () => rows.shift() }) }),
  };
  const error = await migrationCutover(tx as never, {
    id,
    action: 'prepare',
    acceptedGaps: [],
    plan: {
      sources: [
        {
          connectionId: id,
          service: 'slack',
          liveAfter: '2020-01-01T00:00:00Z',
          nativeIdPrefix: '',
        },
      ],
      workflows: [
        {
          name: 'Posts',
          sourceConnectionId: id,
          ruleId: id,
          eventType: 'post',
          destinationChannelId: 'C123',
        },
      ],
    },
  }).catch(toApiError);
  expect(error).toMatchObject({
    status: 404,
    hint: expect.stringContaining('GET /v1/routing-rules'),
  });
});

it('only suggests a migration id when the migration is absent', async () => {
  const tx = { select: () => ({ from: () => ({ where: () => [] }) }) };
  const missing = await migrationRun(tx as never, 'id').catch((error: unknown) => error);
  const dataset = new MigrationStateError(
    'NOT_FOUND',
    'Dataset is not selected for this migration.',
  );
  expect(publicError(missing).hint).toContain('start_migration');
  expect(publicError(dataset).hint ?? '').not.toContain('start_migration');
});

it.each([
  ['list_inbound', 'ocmgr inbound list'],
  ['start_migration', 'ocmgr migration start'],
  ['publish_events', 'ocmgr events publish'],
  ['restore_organisation', 'ocmgr organisations restore'],
  ['merge_members', 'ocmgr members merge'],
  ['unmerge_link', 'ocmgr merge undo'],
  ['list_routing_rules', 'ocmgr routing rule list'],
])('names the command for %s at a terminal', (tool, command) => {
  expect(cliText(`Use ${tool}.`)).toBe(`Use ${command}.`);
});
