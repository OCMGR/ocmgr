import { type Case, collect, context, page, transport } from '../../registry/test/awkward.js';
import { StackoverflowConfig } from '../src/index.js';
import { fakeConfig, fakeCredentials, pagingConnector } from './fake-stackoverflow.js';
export default {
  kind: 'stackoverflow',
  name: true,
  title: true,
  exception: {
    check: 1,
    provider: 'Stack Exchange creation_date is an integer count of Unix seconds',
  },
  stop: {
    reason: 'The typed listing rejects a malformed creation_date before advancing',
    error: /invalid listing response/,
    inputs: ['impossible', 'missing', 'blank'],
  },
  read({ rows, size }) {
    const questions = rows.map((r) => ({
      question_id: Number(r.id),
      title: r.title,
      link: r.url,
      body: r.text,
      owner: { user_id: Number(r.author), display_name: r.name, link: r.url },
      creation_date: r.whole,
    }));
    const fetch = transport((u) => {
      const n = Number(u.searchParams.get('page') ?? 1);
      const list = u.pathname.endsWith('/questions');
      return {
        items: list
          ? page(questions, size, n)
          : u.pathname.includes('/users/')
            ? questions.map((q) => q.owner)
            : [],
        has_more: list && n * size < rows.length,
        quota_remaining: 999,
      };
    });
    return collect(
      pagingConnector({ fetch, sleep: async () => {} }),
      context(StackoverflowConfig.parse({ ...fakeConfig, pageSize: size }), fakeCredentials),
    );
  },
} satisfies Case;
