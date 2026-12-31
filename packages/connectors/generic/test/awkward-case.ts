import { type Case, collect, context, page, request } from '../../registry/test/awkward.js';
import { GenericConfig, genericConnector } from '../src/index.js';
export default {
  kind: 'generic',
  stop: {
    reason: 'Generic validates one delivery atomically before intake',
    error: /JSON activity needs an actor, type and valid timestamp/,
    inputs: ['impossible', 'missing', 'blank'],
  },
  name: true,
  title: true,
  limits: [200],
  hookOnly: 'Generic accepts pushes and deliveries. Its backfill is empty.',
  read({ rows, size }) {
    const deliveries = Array.from({ length: Math.ceil(rows.length / size) }, (_, i) => {
      const batch = page(rows, size, i + 1);
      return request({
        users: batch.map((r) => ({ id: r.author, name: r.name })),
        activities: batch.map((r) => ({
          id: r.id,
          userId: r.author,
          type: 'message',
          occurredAt: r.time,
          title: r.title,
          url: r.url,
          text: r.text,
        })),
      });
    });
    return collect(genericConnector, context(GenericConfig.parse({})), deliveries);
  },
} satisfies Case;
