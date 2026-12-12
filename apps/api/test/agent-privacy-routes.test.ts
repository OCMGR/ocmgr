/**
 * ADR 0047: a route that answers with a file, a rendered image or a CSV body
 * is something the agent projection cannot inspect, so its tool must carry a
 * `file` refusal (checked before the handler, so nothing is written first).
 * A conditional refusal must cover the format the route forces.
 */
import { describe, expect, it } from 'vitest';
import { boundRoutes } from '../src/v1/bindings.js';

describe('file-shaped routes are refused on non-standard agent channels', () => {
  const routes = boundRoutes().filter(
    (route) =>
      route.csvFile !== undefined ||
      route.responseFormat !== undefined ||
      route.csvAttachment !== undefined,
  );
  it('finds the file-shaped routes', () => {
    expect(routes.length).toBeGreaterThanOrEqual(7);
  });
  for (const route of routes)
    it(`${route.method} ${route.path}`, () => {
      const refusals = (route.definition.privacy.refuse ?? []).filter((r) => r.kind === 'file');
      const forced = route.responseFormat;
      expect(
        refusals.some(
          (r) =>
            r.when === undefined ||
            (forced !== undefined && r.when.input.includes('format') && r.when.in.includes(forced)),
        ),
        `${route.definition.name} needs a file refusal in tool-privacy.ts`,
      ).toBe(true);
    });
});
