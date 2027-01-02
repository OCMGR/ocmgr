import type { Case } from '../../../../connectors/registry/test/awkward.js';
import { reconcileTypeformAll } from '../../src/typeform-all.js';
import { context } from '../breadth-fakes.js';
import { piece } from './piece.js';
export default {
  kind: 'piece:typeform',
  gaps: {
    full: 'Typeform fills each page up to the page size.',
  },
  title: true,
  async read({ rows, size }) {
    const form = { id: 'FormAA', title: rows[0]?.title };
    const forms = { items: [form], page_count: 1 };
    const config = { enabled: true, form_mode: 'all' };
    const ctx = context(config);
    ctx.credentials = { secret: 'g'.repeat(32), webhookSigningKey: 's'.repeat(32) };
    // Establish a real subscription so the host accepts the all-forms delivery.
    for (let i = 0; i < 10; i++) {
      const result = await reconcileTypeformAll(
        ctx,
        'https://example.org/webhook',
        'f'.repeat(64),
        async (_, url) =>
          url === '/forms'
            ? { items: [{ id: form.id, title: 'Subscribed form' }], page_count: 1 }
            : {},
      );
      ctx.pieceStore = result.store;
      if (result.complete) break;
    }
    const entries = rows.map((r) => ({
      token: `token-${r.id}`,
      submitted_at: r.time,
      hidden: { member_id: r.author },
      answers: [{ text: r.text }],
    }));
    return piece(
      'typeform',
      config,
      (url, q) => {
        if (url === '/forms') return { status: 200, body: forms };
        // Typeform uses the last token only when all 1,000 slots are filled.
        const items =
          entries.length <= size
            ? entries
            : q.before
              ? entries.slice(size)
              : [...Array(1000 - size).fill(entries[0]), ...entries.slice(0, size)];
        return { status: 200, body: { items } };
      },
      entries.map((e) => ({
        event_type: 'form_response',
        form_response: { ...e, form_id: form.id, definition: form },
      })),
      ctx.pieceStore,
    );
  },
} satisfies Case;
