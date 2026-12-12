/** Operator probes of the reviewed pins. Synthetic records only; never a graph member. */

import { randomUUID } from 'node:crypto';
import { fillSinkTokens, type SinkAction, type SinkMapping } from '@ocmgr/connector-catalogue';
import type { ConnectorContext } from '@ocmgr/core';
import { z } from 'zod';
import type { PieceMapping } from './catalogue.js';
import { callPiece, type PieceConfig, PieceHttpError, type PieceRuntime } from './runtime.js';
import { warehouseSinkProps } from './sink-props.js';

export const SinkLiveCheckOptions = z.strictObject({
  dryRun: z.boolean().default(false),
  field: z
    .string()
    .regex(/^[A-Za-z][A-Za-z0-9_]*__c$/)
    .default('OCMGR_Activity_90d__c'),
});
export type SinkLiveCheckOptions = z.infer<typeof SinkLiveCheckOptions>;
export interface LiveCheckStep {
  name: string;
  sent: Record<string, unknown>;
  received?: unknown;
  status: 'planned' | 'pass' | 'fail';
}
export interface SinkLiveCheckResult {
  probeId: string;
  vendor: string;
  dryRun: boolean;
  ok: boolean | null;
  steps: LiveCheckStep[];
}
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** A pinned custom_api_call may wrap the provider's answer in `response`. */
const envelopeOf = (value: unknown): Record<string, unknown> => {
  const raw = record(value);
  return Object.hasOwn(raw, 'response') ? record(raw.response) : raw;
};

/** Keep probe evidence, but never print credentials a provider echoes. */
function evidence(value: unknown, secrets: string[]): unknown {
  if (typeof value === 'string') {
    for (const secret of secrets)
      if (secret) value = (value as string).split(secret).join('[redacted]');
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => evidence(item, secrets));
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        /authorization|password|token|secret|cookie/i.test(key)
          ? '[redacted]'
          : evidence(item, secrets),
      ]),
    );
  return value;
}

export async function runSinkLiveCheck(
  sink: SinkMapping,
  piece: PieceMapping,
  config: Record<string, unknown>,
  options: SinkLiveCheckOptions,
  context?: ConnectorContext<PieceConfig>,
  runtime: PieceRuntime = {},
  /** Salesforce sessions expire without warning; the caller holds the refresh. */
  refresh?: (rejected: Record<string, string>) => Promise<ConnectorContext<PieceConfig>>,
): Promise<SinkLiveCheckResult> {
  const vendor = sink.id;
  if (!['hubspot', 'salesforce', 'snowflake'].includes(vendor))
    throw new Error('Live checks support hubspot, salesforce and snowflake mappings only');
  if (sink.sink.piece !== piece.piece.name) throw new Error('Live check piece does not match sink');
  const probeId = randomUUID();
  const result: SinkLiveCheckResult = {
    probeId,
    vendor,
    dryRun: options.dryRun,
    ok: null,
    steps: [],
  };
  const stringsOf = (credentials: Record<string, unknown> | undefined) =>
    Object.values(credentials ?? {}).filter((v): v is string => typeof v === 'string');
  const secrets = stringsOf(context?.credentials);
  let active = context;
  const step = async (
    name: string,
    propsValue: Record<string, unknown>,
    accept: (body: Record<string, unknown>, status: number) => boolean,
    action = 'custom_api_call',
  ): Promise<Record<string, unknown>> => {
    const item: LiveCheckStep = { name, sent: { action, propsValue }, status: 'planned' };
    result.steps.push(item);
    if (options.dryRun) return {};
    if (!active) throw new Error('A live check needs connection credentials');
    const refreshable = refresh && vendor === 'salesforce' && active.credentials.access_token;
    const send = async (ctx: ConnectorContext<PieceConfig>, first: boolean): Promise<unknown> => {
      try {
        return (
          await callPiece(piece, ctx, { kind: 'action', name: action, propsValue }, runtime, 30_000)
        ).result;
      } catch (err) {
        if (first && refreshable && err instanceof PieceHttpError && err.status === 401)
          return { status: 401 };
        // The sandbox intentionally withholds provider exception prose. Do not
        // undo that boundary just to fill an evidence column.
        item.received =
          err instanceof PieceHttpError
            ? { status: err.status, body: 'withheld by sandbox' }
            : { error: 'piece invocation failed; provider exception text withheld' };
        item.status = 'fail';
        throw new ProbeFailed();
      }
    };
    let response = await send(active, true);
    if (refreshable && envelopeOf(response).status === 401) {
      // A definitive 401 did not perform the step: refresh once and repeat it.
      active = await refresh({ ...active.credentials });
      secrets.push(...stringsOf(active.credentials));
      response = await send(active, false);
    }
    item.received = evidence(response, secrets);
    const envelope = envelopeOf(response);
    const status = Number(envelope.status ?? (action === 'upsert_row' ? 200 : 0));
    const body = record(envelope.body ?? response);
    item.status = accept(body, status) ? 'pass' : 'fail';
    if (item.status === 'fail') throw new ProbeFailed();
    return body;
  };
  const http = (
    method: string,
    path: string,
    body?: unknown,
    query: Record<string, string> = {},
  ) => ({
    method,
    url: { url: path },
    headers: {},
    queryParams: query,
    ...(body === undefined ? { body_type: 'none' } : { body_type: 'json', body: { data: body } }),
    failsafe: true,
    timeout: 30,
    followRedirects: false,
  });
  const success = (_body: Record<string, unknown>, status: number) => status >= 200 && status < 300;
  /*
   * The mapping's own request, not one written twice.
   *
   * `verify` creates the key property through `key_property_create`, and for
   * HubSpot that is a *batch* that makes the eight `ocmgr_*` properties the
   * fields write alongside it. A probe that posted a single property of its own
   * would leave the account with the key alone — and `verify`, which creates
   * only after a 404, would then find the key, create nothing, and every
   * delivery afterwards would be refused for a property that is not there. So
   * the probe sends what OCMGR sends, which is also better evidence.
   */
  const mapped = (action: SinkAction) => {
    const tokens = { key_property: sink.sink.key_property };
    return {
      method: action.method,
      url: { url: String(fillSinkTokens(action.path, tokens, true)) },
      headers: {},
      queryParams: fillSinkTokens(action.query, tokens, false),
      ...(action.body === undefined
        ? { body_type: 'none' }
        : { body_type: 'json', body: { data: fillSinkTokens(action.body, tokens) } }),
      failsafe: true,
      timeout: 30,
      followRedirects: false,
    };
  };
  try {
    if (vendor === 'hubspot') {
      const key = sink.sink.key_property;
      const check = sink.sink.key_property_check;
      const create = sink.sink.key_property_create;
      if (check === undefined)
        throw new Error('The hubspot mapping declares no key_property_check to probe');
      let missing = options.dryRun;
      await step('Read key property (create only after 404)', mapped(check), (_body, status) => {
        missing = status === 404;
        return check.ok_status.includes(status) || missing;
      });
      if (missing && create !== undefined)
        await step(
          "Create the mapping's properties if the key is missing",
          mapped(create),
          (_body, status) => create.ok_status.includes(status),
        );
      await step(
        'Read back hasUniqueValue',
        mapped(check),
        (body, status) =>
          check.ok_status.includes(status) &&
          body.name === key &&
          Object.hasOwn(body, 'hasUniqueValue') &&
          body.hasUniqueValue === true,
      );
    } else if (vendor === 'salesforce') {
      const path = '/services/data/v59.0/sobjects/Contact';
      const field = options.field;
      await step(
        'Prove custom numeric field is nillable and writable',
        http('GET', `${path}/describe`),
        (body, status) => {
          const fields = Array.isArray(body.fields) ? body.fields.map(record) : [];
          return (
            status === 200 &&
            fields.some(
              (f) =>
                f.name === field &&
                f.custom === true &&
                f.nillable === true &&
                f.createable === true &&
                f.updateable === true &&
                ['double', 'int', 'currency', 'percent'].includes(String(f.type)),
            )
          );
        },
      );
      const created = await step(
        'Create throwaway Contact with non-null custom field',
        http('POST', path, {
          LastName: `Datum live check ${probeId}`,
          [sink.sink.key_property]: probeId,
          [field]: 7,
        }),
        (body, status) =>
          success(body, status) &&
          body.success === true &&
          typeof body.id === 'string' &&
          /^[A-Za-z0-9]{15,18}$/.test(body.id),
      );
      const id = options.dryRun ? '<created-contact-id>' : String(created.id);
      await step(
        'Read back the non-null baseline',
        http('GET', `${path}/${id}`, undefined, { fields: `Id,${field}` }),
        (body, status) => status === 200 && body[field] === 7,
      );
      await step('PATCH JSON null', http('PATCH', `${path}/${id}`, { [field]: null }), success);
      await step(
        'Read back and prove field cleared',
        http('GET', `${path}/${id}`, undefined, { fields: `Id,${field}` }),
        (body, status) => status === 200 && Object.hasOwn(body, field) && body[field] === null,
      );
    } else {
      const columns: Record<string, unknown> = Object.fromEntries(
        sink.fields.map((field) => [
          field.to,
          field.to.toLowerCase() === sink.sink.key_property ? probeId : null,
        ]),
      );
      columns[sink.sink.key_property] = probeId;
      // Match the engine's warehouse tombstone projection, including its
      // operational stamps as well as the mapped personal fields.
      columns.version = probeId;
      columns.redacted = true;
      const props = warehouseSinkProps(sink.sink.piece, config, {
        match_column: sink.sink.key_property,
        table_column_values: columns,
      });
      await step(
        'upsert_row with NULL personal fields and warehouse tombstone stamps',
        props,
        (body, status) => success(body, status) && body.success === true,
        'upsert_row',
      );
    }
    result.ok = options.dryRun ? null : true;
  } catch (err) {
    if (!(err instanceof ProbeFailed)) throw err;
    result.ok = false;
  }
  return result;
}
class ProbeFailed extends Error {}
