import {
  baseUrl,
  type Case,
  collect,
  context,
  page,
  transport,
} from '../../registry/test/awkward.js';
import { createVerintConnector, VerintConfig } from '../src/index.js';
export default {
  kind: 'verint',
  repeatStops: [
    {
      inputs: ['twice', 'pages', 'overlap'],
      error:
        'Error: Verint returned invalid or overlapping record IDs; restart and reconcile source counts',
      reason:
        'JoinedDate is ascending. A duplicate or overlap can conceal a missing row in the reported total.',
    },
  ],

  name: true,
  limits: [500],
  read({ rows, size }) {
    const users = rows.map((r) => ({
      Id: Number(r.author),
      Username: r.fallback,
      DisplayName: r.name,
      ProfileUrl: r.url,
      JoinDate: r.time,
      AccountStatus: 'Approved',
    }));
    const fetch = transport((u) => {
      const index = Number(u.searchParams.get('PageIndex'));
      const list = u.pathname.includes('/users') ? users : [];
      return {
        [list.length ? 'Users' : 'Forums']: page(list, size, index + 1),
        PageIndex: index,
        PageSize: size,
        TotalCount: list.length,
        Errors: [],
      };
    });
    return collect(
      createVerintConnector({ fetch }),
      context(VerintConfig.parse({ baseUrl, version: '13', pageSize: size }), {
        apiKey: 'key',
        apiUsername: 'reader',
      }),
    );
  },
} satisfies Case;
