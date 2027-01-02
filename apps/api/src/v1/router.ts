import { auditActorNames, authNoteMentions, workspaceMemberContact } from '@ocmgr/auth';
/**
 * `/v1` — the native API. Every address is a capability, zero new logic:
 * each route parses its input with the tool's own Zod schema and calls the
 * tool's own handler, which calls the engine. The MCP server does the same
 * thing with the same list, and the CLI runs the same engine calls, which is
 * what the parity matrix is asserting when it passes.
 *
 * Scopes come from the tool's `write` flag rather than a table here, so a tool
 * that becomes a write cannot keep a read-scoped route by omission.
 */
import { linkSettingsFrom } from '@ocmgr/core';
import { grants } from '@ocmgr/db';
import {
  agentPrivacyMode,
  EntityImageInput,
  isDryRunArgs,
  liveTagNames,
  MemberAvatarInput,
  memberAvatar,
  organisationLogo,
  personalOrganisationReferences,
  requireLinks,
  trackedLinkIcon,
} from '@ocmgr/engine';
import { directContext, feedbackNotifyOption, invokeTool } from '@ocmgr/mcp';
import { type Context, Hono } from 'hono';
import { DEFAULT_MAX_BODY_BYTES, readJson } from '../body.js';
import { badRequest, forbidden } from '../errors.js';
import { exploreAccess } from '../explore-access.js';
import type { HostingGate } from '../hosting-gate.js';
import { imageResponse } from '../image-response.js';
import type { ApiEnv } from '../principal.js';
import { actorFor, crossSiteWrite, requireScope } from '../principal.js';
import { type QueryValues, singleQueryValue } from '../query-value.js';
import type { RateLimiter } from '../rate-limit.js';
import { restGuidance } from '../rest-text.js';
import type { ServerDeps } from '../types.js';
import { sessionQueryFields } from '../workspace-precondition.js';
import { apiKeyCapabilities } from './api-keys.js';
import { object, TAG_PARAMS } from './bindings/shared.js';
import { boundRoutes } from './bindings.js';
import { openThenUnlink } from './csv-download.js';
import { queryInput, rejectUnknownQuery } from './query.js';

export { actorFor } from '../principal.js';

/**
 * Whether this caller asked for the export as a file rather than for the envelope
 * around it.
 *
 * Two ways to ask, and both are deliberate acts: `download=1`, which is what
 * the web UI's export link sets, and `Accept: text/csv`, which is what a
 * client that wants a spreadsheet says. A browser following a plain link sends
 * `text/html,…`; a script that does not ask also gets the envelope.
 * `download=1` works for `format=json` too, because an export past the
 * inline cap has no envelope at all: it is refused.
 */
function wantsFile(c: Context<ApiEnv>, parsed: unknown, query: QueryValues): boolean {
  const values = query.download ?? [];
  const [download] = values;
  if (
    values.length > 1 ||
    (download !== undefined && !['true', 'false', '1', '0'].includes(download))
  )
    throw badRequest('Send download once, with a value of true, false, 1 or 0.');
  if (download === '1' || download === 'true') return true;
  const format = (parsed as { format?: unknown }).format;
  if (format !== undefined && format !== 'csv') return false;
  return (c.req.header('accept') ?? '').split(',').some((part) => {
    const [type, ...parameters] = part.split(';');
    if (type?.trim().toLowerCase() !== 'text/csv') return false;
    const quality = parameters.find((parameter) => /^\s*q\s*=/i.test(parameter));
    return quality === undefined || Number(quality.split('=')[1]) > 0;
  });
}

export function v1Router(
  deps: ServerDeps & { limiter: RateLimiter; gate?: HostingGate | undefined },
): Hono<ApiEnv> {
  const app = new Hono<ApiEnv>();
  /*
   * ADR 0047 for the two portraits. A face is as identifying as a name, so an
   * agent-purpose key in a pseudonymous workspace gets no avatar at all; a
   * logo is a company's mark, so it is refused only where the organisation is
   * small enough to be one person (the same rule that withholds its name).
   * Masked mode is about addresses and leaves both alone. Hosted MCP has no
   * image route: run_report's PNG is refused as a file outside standard.
   */
  const agentKey = (c: Context<ApiEnv>) => {
    const principal = c.get('principal');
    return principal.kind === 'api_key' && principal.purpose === 'agent';
  };
  app.get('/members/:id/avatar', requireScope('read'), async (c) => {
    const query = c.req.queries();
    rejectUnknownQuery(query, ['identity', ...Object.keys(sessionQueryFields)]);
    const { id, identity } = MemberAvatarInput.parse({
      id: c.req.param('id'),
      identity: singleQueryValue('identity', query.identity),
    });
    const image = await deps.db.tenant(c.get('principal').workspaceId, async (tx) => {
      if (agentKey(c) && (await agentPrivacyMode(tx)) === 'pseudonymous')
        throw forbidden(
          'Agent privacy is pseudonymous in this workspace: member avatars are not returned to agents.',
          'Use an integration key or a signed-in session.',
        );
      return memberAvatar(tx, id, identity);
    });
    return imageResponse(c, image);
  });
  app.get('/organisations/:id/logo', requireScope('read'), async (c) => {
    rejectUnknownQuery(c.req.queries(), Object.keys(sessionQueryFields));
    const { id } = EntityImageInput.parse({ id: c.req.param('id') });
    const image = await deps.db.tenant(c.get('principal').workspaceId, async (tx) => {
      if (
        agentKey(c) &&
        (await agentPrivacyMode(tx)) === 'pseudonymous' &&
        (await personalOrganisationReferences(tx, [id])).has(id)
      )
        throw forbidden(
          'Agent privacy is pseudonymous in this workspace: the logo of an organisation this small is withheld from agents, like its name.',
          'Use an integration key or a signed-in session.',
        );
      return organisationLogo(tx, id);
    });
    return imageResponse(c, image);
  });
  /*
   * A tracked link's target-site favicon (ADR 0046), fetched server-side so no
   * browser asks a third-party favicon service where a link goes. Refused with
   * CONFIG while OCMGR_LINKS is off, like every link tool.
   */
  app.get('/tracked-links/:id/icon', requireScope('read'), async (c) => {
    requireLinks(linkSettingsFrom(process.env));
    rejectUnknownQuery(c.req.queries(), Object.keys(sessionQueryFields));
    const { id } = EntityImageInput.parse({ id: c.req.param('id') });
    const image = await deps.db.tenant(c.get('principal').workspaceId, (tx) =>
      trackedLinkIcon(tx, id),
    );
    return imageResponse(c, image);
  });
  const maxBody = deps.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  for (const route of boundRoutes()) {
    const scope = route.scope ?? (route.definition.write ? 'write' : 'read');
    // An explicitly paired report-only credential has zero general API scopes.
    // Only these reporting endpoints may ask the engine to verify its binding.
    const reporting =
      route.tool === 'automation_callback' ||
      route.tool === 'start_workflow_run' ||
      route.tool === 'report_workflow_progress' ||
      route.tool === 'report_community_action';
    const handler = async (c: Context<ApiEnv>) => {
      const principal = c.get('principal');
      // Hono discards the GET body for HEAD. Avoid opening an unread file stream
      // or creating a member export and disclosure receipt for a metadata probe.
      if ((route.csvFile || route.csvAttachment) && c.req.method === 'HEAD') {
        c.header('Cache-Control', 'private, no-store');
        c.header('Allow', 'GET');
        return c.body(null, 405);
      }
      const sideEffect = route.externalSideEffects;
      if (sideEffect !== undefined) {
        c.header('Cache-Control', 'private, no-store');
        // Hono dispatches HEAD to GET handlers. A metadata probe must never
        // send community data to a provider or spend its monthly allowance.
        if (c.req.method === 'HEAD') {
          c.header('Allow', route.method);
          return c.body(null, 405);
        }
        if (
          principal.kind === 'session' &&
          crossSiteWrite(c.req.raw.headers, 'POST', deps.auth?.publicUrl ?? deps.publicUrl ?? null)
        ) {
          throw forbidden(`a session cookie cannot authorise a cross-site ${sideEffect}`);
        }
        // A source-chosen portrait can name this same-origin GET endpoint.
        // Images carry cookies and same-origin Fetch Metadata too, but cannot
        // attach an explicit header. Origin alone is not evaluation intent.
        if (
          principal.kind === 'session' &&
          c.req.header('x-ocmgr-evaluation-intent') !== 'evaluate'
        ) {
          throw forbidden(
            `a browser ${sideEffect} requires explicit intent`,
            'Send X-OCMGR-Evaluation-Intent: evaluate from a deliberate same-origin fetch.',
          );
        }
      }
      // Reads use path/query inputs. A DELETE binding can explicitly accept
      // a JSON body as well (for example the reason for undoing a link).
      // An empty body on a write is absent rather than malformed, so bindings
      // whose input is all path (`body ?? {}`) accept `curl -X POST`. A write
      // whose binding reads no body is refused by `queryInput` if it has one.
      const body =
        route.method === 'GET'
          ? undefined
          : await readJson(c, Math.max(maxBody, route.maxBodyBytes ?? 0), {
              emptyIsAbsent: true,
            });
      // A tag filter's comma is a list separator unless the whole value is a
      // tag's name; only that question needs the database, and only when a
      // value has a comma in it to ask about.
      // Hono decodes the whole query on each queries(name) call.
      const query = c.req.queries();
      let raw = queryInput(c, route, body, query);
      const commaTagValues =
        route.method === 'GET'
          ? TAG_PARAMS.flatMap((name) => query[name] ?? []).filter((v) => v.includes(','))
          : [];
      if (commaTagValues.length > 0) {
        c.set(
          'wholeTagNames',
          await deps.db.tenant(principal.workspaceId, (tx) => liveTagNames(tx, commaTagValues)),
        );
        raw = queryInput(c, route, body, query);
      }
      if (deps.gate) {
        const error = await deps.gate.variantError(principal.workspaceId, route.tool, raw);
        if (error) throw error;
      }
      // The tool's schema is the validator. A REST client and an agent get the
      // same "you sent the wrong thing" for the same mistake, because it is the
      // same schema saying so.
      const parsed = route.definition.input.parse(raw);
      // Path-only bindings and schemas that strip unknown keys can both drop
      // preview flags. A raw push or identity fragment is data, not options.
      // JSON null is how some clients send no body, and it can carry no flag.
      if (route.bodyKey === undefined && body !== undefined && body !== null) {
        const options = object(body, 'the request body');
        for (const key of ['dry_run', 'dryRun'] as const) {
          if (!Object.hasOwn(options, key)) continue;
          const value = options[key];
          if (typeof value !== 'boolean' || (parsed as Record<string, unknown>)[key] !== value)
            throw badRequest(
              `This request cannot apply ${key} from the JSON body.`,
              'Check the route in /openapi.json for supported preview options and where to send them.',
            );
        }
      }
      c.set('dryRun', isDryRunArgs(parsed));
      const exportFileRequested = Boolean(
        route.csvFile || (route.csvAttachment && wantsFile(c, parsed, query)),
      );
      const createWorkspace = deps.createWorkspace;
      const workflowReportOnly =
        reporting && principal.kind === 'api_key' && principal.scopes.length === 0;
      const ctx = directContext({
        workflowReportOnly,
        demoVisitor:
          (principal.kind === 'session' || principal.kind === 'oauth') &&
          principal.workspaceId === deps.auth?.demoWorkspaceId,
        demo: principal.kind === 'session' && principal.workspaceId === deps.auth?.demoWorkspaceId,
        agentChannel: principal.kind === 'api_key' && principal.purpose === 'agent',
        // One mode read per request (ADR 0047).
        agentPrivacy: {},
        exploreAccess: exploreAccess(deps, c.req.raw, principal, deps.limiter),
        credentialEnv: deps.credentialEnv ?? {},
        db: deps.db,
        ...apiKeyCapabilities(principal, deps.auth, deps.db),
        ...(createWorkspace && (principal.kind === 'session' || principal.kind === 'oauth')
          ? {
              createWorkspace: (input: import('@ocmgr/core').WorkspaceCreation) =>
                createWorkspace({
                  ...input,
                  fromWorkspaceId: principal.workspaceId,
                  creatorUserId: principal.userId,
                  addOwnerMember: true,
                }),
            }
          : {}),
        publicUrl: deps.publicUrl ?? deps.auth?.publicUrl ?? 'http://localhost',
        workspaceId: principal.workspaceId,
        ...(deps.auth === undefined
          ? {}
          : {
              noteMentions: authNoteMentions(deps.auth, principal.workspaceId),
              ...feedbackNotifyOption(deps.auth.mailer, {
                to: process.env.OCMGR_FEEDBACK_EMAIL,
                publicUrl: deps.publicUrl ?? deps.auth.publicUrl,
                sender: (userId, workspaceId) =>
                  workspaceMemberContact(
                    deps.auth as NonNullable<typeof deps.auth>,
                    workspaceId,
                    userId,
                  ),
              }),
              auditActorNames: (ids: string[]) =>
                auditActorNames(
                  deps.auth as NonNullable<typeof deps.auth>,
                  principal.workspaceId,
                  ids,
                  actorFor(principal).type === 'user' ? actorFor(principal).id : undefined,
                ),
            }),
        // Input-specific gates in shared handlers need the actual capability.
        writeEnabled: grants(principal.scopes, 'write') || workflowReportOnly,
        /**
         * The one thing `write` is not enough for: undoing a merge somebody
         * pinned. It is passed as a capability on the context rather than
         * checked in a route table, so the tool decides what it means and the
         * three surfaces cannot drift on it.
         */
        adminEnabled: grants(principal.scopes, 'admin'),
        actor: actorFor(principal),
        ...(principal.kind === 'session' ? { cardSenderName: principal.name } : {}),
        surface: principal.kind === 'session' ? 'web' : 'rest',
        managed: deps.hosted === true,
        ...(deps.importRoot !== undefined ? { importRoot: deps.importRoot } : {}),
        ...(deps.exportDir !== undefined ? { exportDir: deps.exportDir } : {}),
        ...(deps.inlineExportBytes !== undefined
          ? { inlineExportBytes: deps.inlineExportBytes }
          : {}),
        ...(route.csvFile || route.csvAttachment ? { retainExportFile: exportFileRequested } : {}),
        ...(deps.enqueueInbound === undefined
          ? {}
          : { enqueueInbound: deps.enqueueInbound.bind(undefined, principal.workspaceId) }),
        ...(deps.enqueueBackfill === undefined
          ? {}
          : { enqueueBackfill: deps.enqueueBackfill.bind(undefined, principal.workspaceId) }),
        ...(deps.enqueueLinkIcons === undefined
          ? {}
          : { enqueueLinkIcons: deps.enqueueLinkIcons.bind(undefined, principal.workspaceId) }),
        ...(deps.enqueueSegmentRefresh === undefined
          ? {}
          : {
              enqueueSegmentRefresh: deps.enqueueSegmentRefresh.bind(
                undefined,
                principal.workspaceId,
              ),
            }),
        ...(deps.enqueueSinkBackfill === undefined
          ? {}
          : { enqueueSinkBackfill: deps.enqueueSinkBackfill }),
        ...(deps.dbStatements ? { dbStatements: deps.dbStatements } : {}),
        ...(deps.queueOps !== undefined ? { queueOps: deps.queueOps } : {}),
        ...(deps.eventsClient !== undefined ? { eventsClient: deps.eventsClient } : {}),
        // The merge tools call this after they commit; it is what turns a
        // decision made here into an edit of the card already in the channel.
        ...(deps.activityTagged
          ? {
              activityTagged: (id: string) =>
                deps.activityTagged?.(principal.workspaceId, id) ?? Promise.resolve(),
            }
          : {}),
        ...(deps.relabel !== undefined
          ? {
              relabel: (ids: readonly string[]) =>
                deps.relabel?.(principal.workspaceId, ids) ?? Promise.resolve(),
            }
          : {}),
      });
      const result = await invokeTool(route.definition, ctx, parsed);
      if (route.responseFormat) {
        const rendered = result as { data: string; mime_type: string };
        c.header('Content-Type', rendered.mime_type);
        c.header('Cache-Control', 'private, no-store');
        c.header('Content-Disposition', `attachment; filename="report.${route.responseFormat}"`);
        return c.body(
          route.responseFormat === 'png'
            ? new Uint8Array(Buffer.from(rendered.data, 'base64'))
            : rendered.data,
        );
      }
      if (exportFileRequested) {
        const envelope = result as { content?: unknown; path?: unknown };
        /*
         * A caller that asked for the file gets the file, whatever its size.
         * Past the inline cap the tool has written it to this server's disk,
         * and a path there is no answer to somebody who cannot log in to the
         * server. It is unlinked once open: the response is the only copy
         * anybody asked for, so none waits for the hourly sweep.
         */
        const file =
          typeof envelope.path === 'string'
            ? await openThenUnlink(envelope.path, c.req.raw.signal)
            : undefined;
        if (file === null) return c.body(null);
        if (file !== undefined || typeof envelope.content === 'string') {
          const json = (parsed as { format?: unknown }).format === 'json';
          const filename = route.csvFile ?? route.csvAttachment ?? 'export.csv';
          c.header('Content-Type', json ? 'application/json' : 'text/csv; charset=utf-8');
          c.header('Cache-Control', 'private, no-store');
          c.header(
            'Content-Disposition',
            `attachment; filename="${json ? filename.replace(/\.csv$/, '.json') : filename}"`,
          );
          return c.body(file ?? (envelope.content as string));
        }
      }
      const status =
        route.tool === 'enrich_member' && (result as { status?: string }).status !== 'queued'
          ? 200
          : route.reuseStatus !== undefined && (result as { created?: boolean }).created === false
            ? route.reuseStatus
            : (route.status ?? 200);
      return c.json(restGuidance(route.tool, result) as Record<string, unknown>, status);
    };
    // `honoPath` where the public shape is not a shape Hono's router can
    // parse. It is set on exactly one route — `POST /v1/review/{id}:decide` —
    // and `path` remains what OpenAPI, the docs and the parity table render.
    const mount = route.honoPath ?? route.path;
    if (route.definition.name === 'create_api_key')
      app.post(mount, async (c, next) => {
        if (c.get('principal').kind !== 'session')
          throw forbidden(
            'A key cannot issue another key.',
            'Sign in and use Settings → Access, or run `ocmgr apikey create` at a terminal.',
          );
        await next();
      });
    if (route.method === 'GET') app.get(mount, requireScope(scope), handler);
    else if (route.method === 'PUT') app.put(mount, requireScope(scope), handler);
    else if (route.method === 'PATCH') app.patch(mount, requireScope(scope), handler);
    else if (route.method === 'DELETE') app.delete(mount, requireScope(scope), handler);
    else if (reporting)
      app.post(
        mount,
        async (c, next) => {
          const p = c.get('principal');
          if (
            p?.kind === 'api_key' &&
            p.scopes.length === 0 &&
            process.env.OCMGR_WORKFLOWS !== 'off'
          )
            return next();
          return requireScope(scope)(c, next);
        },
        handler,
      );
    else app.post(mount, requireScope(scope), handler);
  }
  return app;
}
