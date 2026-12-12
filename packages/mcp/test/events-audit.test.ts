/**
 * Every tool that changes somebody's destinations goes through the audit
 * wrapper, and new handlers must do the same.
 *
 * `auditedEventsClient` (packages/events/src/audit.ts) is the one place a
 * change to a destination becomes an `audit_events` row, and it is *opt-in*: a
 * handler holds `ctx.eventsClient()` and chooses to wrap it. Calling
 * `client.deleteDestination(...)` directly would move where a community's
 * events are sent and leave no trace. The wrapper's own tests prove that it
 * records, not that handlers use it.
 *
 * So the property is asserted over the tool list: read each handler's source,
 * find every call to a method the wrapper exists to record, and require the
 * wrapper's name in the same function. `AUDITED_METHODS` is the wrapper's own
 * list, and `KNOWN` the required call sites — a floor rather than a ceiling,
 * so that a file matching nothing fails here instead of passing quietly.
 * Enable/disable use `setDestinationHeld`, which records its own audit rows
 * alongside the durable hold decision instead of using the client wrapper.
 *
 * Two things are deliberately outside it. `publish` is not a destination
 * change: `outbound_publications.published_at` is already the record of it, and a row
 * per event on a hundred-event recovery run would bury destination changes.
 * And sinks (ADR 0031) write into a CRM or a warehouse rather than
 * through Outpost and audit inside the engine's own tenant transaction, so
 * their tools must not reach this client at all.
 */
import { expect, it } from 'vitest';
import { type AnyToolDefinition, TOOLS } from '../src/tools.js';

const body = (tool: AnyToolDefinition): string => tool.handler.toString();

/** Exactly the methods `auditedEventsClient` overrides. */
const AUDITED_METHODS = [
  'createDestination',
  'updateDestination',
  'deleteDestination',
  'setDestinationEnabled',
  'rotateWebhookSecret',
  'retry',
  'portalUrl',
] as const;

const mutates = (source: string): string[] => [
  ...AUDITED_METHODS.filter((method) => new RegExp(`\\.${method}\\s*\\(`).test(source)),
  ...(/\bsetDestinationHeld\b/.test(source) ? ['setDestinationHeld'] : []),
];

// The name alone: a bundler rewrites `f(a)` to `(0, mod.f)(a)`, so the call
// parentheses are not always next to it.
const WRAPPED = /auditedEventsClient\b/;
/** Handlers that obtain the delivery client, however the optional call is spelled. */
const TAKES_CLIENT = /\.eventsClient\s*(\?\.)?\(/;

/** Required call sites: a floor so an empty match cannot pass. */
const KNOWN = [
  'create_destination',
  'create_destinations_portal',
  'delete_destination',
  'disable_destination',
  'enable_destination',
  'retry_event_delivery',
  'rotate_destination_secret',
  'update_destination',
];

it('audits every tool that changes a destination', () => {
  const mutations = TOOLS.filter((tool) => mutates(body(tool)).length > 0);
  const names = mutations.map((tool) => tool.name).sort();
  expect(names).toEqual(expect.arrayContaining(KNOWN));
  for (const tool of mutations) {
    // Direct client mutations still require the wrapper, even when a handler
    // also calls the helper that audits its own enable/disable mutations.
    const direct = mutates(body(tool)).filter((method) => method !== 'setDestinationHeld');
    if (direct.length > 0)
      expect(
        body(tool),
        `${tool.name} calls ${direct.join(', ')} without auditedEventsClient()`,
      ).toMatch(WRAPPED);
    expect(tool.write, `${tool.name} changes a destination and must be a write tool`).toBe(true);
  }
});

it('leaves reads of the delivery service unaudited', () => {
  // The other half of the same property: an audit row for looking is how an
  // audit trail stops being readable.
  for (const tool of TOOLS.filter((t) => !t.write && TAKES_CLIENT.test(body(t)))) {
    expect(body(tool), `${tool.name} is a read and should not audit`).not.toMatch(WRAPPED);
  }
});

it('keeps sink tools off the delivery client', () => {
  const sinks = TOOLS.filter((tool) => /_sink|sink_/.test(tool.name));
  expect(sinks.length).toBeGreaterThan(0);
  for (const tool of sinks) {
    expect(body(tool), `${tool.name} is a sink tool and must not reach Outpost`).not.toMatch(
      TAKES_CLIENT,
    );
  }
});
