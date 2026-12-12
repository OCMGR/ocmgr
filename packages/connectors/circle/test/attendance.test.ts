import { CircleAttendanceWebhook, type ConnectorContext } from '@ocmgr/core';
import { describe, expect, it } from 'vitest';
import {
  attendanceDeliveryKey,
  attendanceEnvelope,
  verifyAttendanceWebhook,
} from '../src/attendance.js';
import { CircleConfig, createCircleConnector } from '../src/index.js';

const received = '2026-10-01T12:00:00.000Z';
const processing = '2026-11-02T12:00:00.000Z';
const secret = 'synthetic-circle-receiver-secret-12345678';
const body = {
  type: 'live_event_ended',
  data: {
    event_id: 30,
    space_id: 20,
    community_id: 42,
    community_member_id: 10,
    event_name: 'PRIVATE NAME',
    email: 'PRIVATE EMAIL',
  },
  unexpected: 'PRIVATE EXTRA',
};
const ctx: ConnectorContext<CircleConfig> = {
  connectionId: '11111111-1111-4111-8111-111111111111',
  ingestRunId: 'run',
  credentials: { token: 'fixture', secret },
  config: CircleConfig.parse({
    communityId: '42',
    monthlyRequestBudget: 100,
    attendanceEvents: [{ eventId: '30', spaceId: '20' }],
  }),
  now: () => received,
  processingNow: () => processing,
};
const req = {
  method: 'POST',
  url: `https://ocmgr.example/webhooks/circle/${ctx.connectionId}/${secret}`,
  headers: {},
  rawBody: JSON.stringify(body),
};
const person = { id: 10, user_id: 77, community_id: 42 };
const event = {
  id: 30,
  name: 'Event',
  space: { id: 20, community_id: 42 },
  starts_at: '2026-10-01T13:00:00Z',
  location_type: 'live_room',
};
function connector(overrides: { person?: unknown; event?: unknown; status?: number } = {}) {
  const calls: string[] = [];
  const c = createCircleConnector({
    fetch: async (input) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      return Response.json(
        path.includes('community_members/')
          ? (overrides.person ?? person)
          : (overrides.event ?? event),
        { status: overrides.status ?? 200 },
      );
    },
  });
  return { c, calls };
}
describe('Circle observed attendance', () => {
  it('authenticates only the exact secret-path source, before any provider call', () => {
    expect(() => verifyAttendanceWebhook(ctx, req)).not.toThrow();
    for (const url of [
      req.url.replace(secret, 'wrong'),
      req.url.replace(ctx.connectionId, 'other'),
      req.url.replace('/circle/', '/generic/'),
      req.url.replace(`/${secret}`, ''),
    ])
      expect(() => verifyAttendanceWebhook(ctx, { ...req, url })).toThrow();
    expect(() =>
      verifyAttendanceWebhook(
        { ...ctx, credentials: { secret: 'short' } },
        { ...req, url: req.url.replace(secret, 'short') },
      ),
    ).toThrow();
  });
  it('allowlists transport and canonical dedupe without retaining arbitrary text', () => {
    const parsed = CircleAttendanceWebhook.parse(body);
    expect(JSON.stringify(parsed)).not.toMatch(/PRIVATE|event_name|email|unexpected/);
    expect(attendanceDeliveryKey(parsed)).toBe(
      attendanceDeliveryKey(
        attendanceEnvelope(ctx, JSON.stringify({ ...body, unexpected: 'changed' })),
      ),
    );
    for (const bad of [0, -1, 1.2, Number.MAX_SAFE_INTEGER + 1, '30'])
      expect(
        CircleAttendanceWebhook.safeParse({ ...body, data: { ...body.data, event_id: bad } })
          .success,
      ).toBe(false);
  });
  it('refuses disabled, mismatched or unselected scope', () => {
    for (const config of [
      { ...ctx.config, events: false },
      { ...ctx.config, attendanceEvents: [] },
      { ...ctx.config, communityId: '43' },
    ])
      expect(() => attendanceEnvelope({ ...ctx, config }, req.rawBody)).toThrow();
    expect(() =>
      attendanceEnvelope(ctx, JSON.stringify({ ...body, data: { ...body.data, space_id: 21 } })),
    ).toThrow();
  });
  it('acknowledges only the authenticated fixed-admin setup probe without provider reads', async () => {
    const { c, calls } = connector();
    const probeContext = { ...ctx, config: { ...ctx.config, headlessMemberId: '10' } };
    const probe = {
      type: 'live_event_ended',
      data: { community_id: 42, community_member_id: 10, event_id: 1, space_id: 1 },
    };
    const request = { ...req, rawBody: JSON.stringify(probe) };
    await expect(c.webhookIntake?.(probeContext, request)).resolves.toMatchObject({
      providerEventId: expect.stringMatching(/^setup-probe:/),
      response: { status: 200, body: '{"ok":true,"setupProbe":true}' },
    });
    for (const config of [
      ctx.config,
      { ...probeContext.config, headlessMemberId: '11' },
      { ...probeContext.config, communityId: '43' },
      { ...probeContext.config, events: false },
      { ...probeContext.config, attendanceEvents: [] },
    ])
      await expect(c.webhookIntake?.({ ...probeContext, config }, request)).rejects.toThrow();
    for (const badRequest of [
      { ...request, method: 'GET' },
      { ...request, url: request.url.replace(secret, 'wrong') },
      { ...request, rawBody: JSON.stringify({ ...probe, extra: true }) },
      { ...request, rawBody: JSON.stringify({ ...probe, data: { ...probe.data, extra: true } }) },
      { ...request, rawBody: JSON.stringify({ ...probe, type: 'event_ended' }) },
      { ...request, rawBody: JSON.stringify({ ...probe, data: { ...probe.data, event_id: 2 } }) },
      { ...request, rawBody: JSON.stringify({ ...probe, data: { ...probe.data, space_id: 2 } }) },
    ])
      await expect(c.webhookIntake?.(probeContext, badRequest)).rejects.toThrow();
    // A replay cannot transform the setup probe into attendance, even if 1/1 is selected later.
    for (const webhookVerified of [false, true])
      await expect(
        c.handleWebhook?.(
          {
            ...probeContext,
            webhookVerified,
            config: { ...probeContext.config, attendanceEvents: [{ eventId: '1', spaceId: '1' }] },
          },
          request,
        ),
      ).rejects.toThrow('setup probe is not attendance');
    expect(calls).toEqual([]);
    await expect(c.webhookIntake?.(ctx, req)).resolves.toEqual({
      providerEventId: attendanceDeliveryKey(attendanceEnvelope(ctx, req.rawBody)),
    });
  });
  it('verifies attendance-only Admin API access without requiring a Headless token', async () => {
    let clock = Date.parse(processing);
    const calls: string[] = [];
    const c = createCircleConnector({
      fetch: async (input) => {
        calls.push(new URL(String(input)).pathname);
        clock += 1000;
        return Response.json(
          String(input).includes('community_members/')
            ? person
            : { id: 42, name: 'Synthetic community' },
        );
      },
    });
    const fixedAdmin = {
      ...ctx,
      processingNow: () => new Date(clock).toISOString(),
      config: { ...ctx.config, headlessMemberId: '10' },
    };
    await expect(c.verify(fixedAdmin)).resolves.toMatchObject({
      ok: true,
      message: 'Circle Admin API v2 access verified.',
      details: { headless: 'disabled' },
    });
    expect(calls).toEqual(['/api/admin/v2/community']);
    // Selecting a real Headless consumer still requires its credential.
    await expect(
      c.verify({ ...fixedAdmin, config: { ...fixedAdmin.config, courseIds: ['50'] } }),
    ).resolves.toMatchObject({
      ok: false,
      message: expect.stringContaining('Circle Headless Auth token is missing'),
    });
  });
  it('resolves the member namespace and preserves receipt time without activity or fake end time', async () => {
    const { c, calls } = connector();
    const result = await c.handleWebhook?.({ ...ctx, webhookVerified: true }, req);
    expect(calls).toEqual(['/api/admin/v2/community_members/10', '/api/admin/v2/events/30']);
    expect(result?.attendance).toEqual([
      {
        externalId: '42:user:77',
        eventId: '30',
        spaceId: '20',
        observedAt: received,
        occurredAt: null,
        basis: 'circle_attended_live_event_workflow',
      },
    ]);
    expect(result?.activities).toEqual([]);
    expect(result?.fragments).toEqual([]);
    // Deliveries must not contend for the piece store revision; see handleAttendanceWebhook.
    expect(result?.pieceStore).toBeUndefined();
    expect(result?.events?.[0]).toMatchObject({ cancellationKnown: false });
  });
  it.each([
    { ...person, id: 11 },
    { ...person, community_id: 43 },
    { ...person, user_id: null },
  ])('rejects an unbound member', async (person) => {
    const { c } = connector({ person });
    await expect(c.handleWebhook?.({ ...ctx, webhookVerified: true }, req)).rejects.toThrow();
  });
  it.each([
    { ...event, id: 31 },
    { ...event, space: { id: 21, community_id: 42 } },
    { ...event, space: { id: 20, community_id: 43 } },
  ])('rejects an unbound event', async (event) => {
    const { c } = connector({ event });
    await expect(c.handleWebhook?.({ ...ctx, webhookVerified: true }, req)).rejects.toThrow();
  });
  it.each([404, 500])(
    'retains provider failure %s for repair/replay instead of empty success',
    async (status) => {
      const { c } = connector({ status });
      await expect(c.handleWebhook?.({ ...ctx, webhookVerified: true }, req)).rejects.toThrow(
        `HTTP ${status}`,
      );
    },
  );
});
