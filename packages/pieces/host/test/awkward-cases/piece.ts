import { collect, replay, request } from '../../../../connectors/registry/test/awkward.js';
import { pieceMapping } from '../../src/catalogue.js';
import { createPieceConnector } from '../../src/connector.js';
import { context, fakeRuntime, type Route } from '../breadth-fakes.js';

export function piece(
  kind: string,
  config: Record<string, unknown>,
  route: Route,
  hooks: unknown[] = [],
  store = {},
) {
  const pages = replay<ReturnType<Route>>();
  const connector = createPieceConnector(
    pieceMapping(kind),
    fakeRuntime((url, query, call) => pages(url, query, () => route(url, query, call))),
  );
  const ctx = context(connector.configSchema.parse(config));
  return collect(
    connector,
    { ...ctx, webhookVerified: true, pieceStore: store },
    hooks.map((body) => request(body)),
  );
}
