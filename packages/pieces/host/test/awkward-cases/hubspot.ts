import { type Case, page } from '../../../../connectors/registry/test/awkward.js';
import { piece } from './piece.js';
export default {
  kind: 'piece:hubspot',
  jobTitlePlaceholder:
    'NA is a job-title placeholder. Restoring it would add a profile observation.',

  profileOnly: 'CRM readback returns assertions and contact fragments',
  name: true,
  title: true,
  read({ rows, size }) {
    const contacts = rows.map((r) => ({
      id: r.author,
      updatedAt: r.time,
      properties: {
        firstname: r.given,
        lastname: r.family,
        jobtitle: r.title,
        hs_linkedin_url: r.url,
        email: `${r.author}@example.org`,
      },
    }));
    return piece(
      'hubspot',
      { hubspotPortalId: '123' },
      (url, q) => {
        const n = Number(q.after ?? 1);
        const list = url.endsWith('/contacts') ? contacts : [];
        return {
          status: 200,
          body: contacts.find((c) => url.endsWith(`/${c.id}`)) ?? {
            results: page(list, size, n),
            ...(n * size < list.length ? { paging: { next: { after: String(n + 1) } } } : {}),
          },
        };
      },
      rows.map((r) => [
        { objectId: Number(r.author), portalId: 123, subscriptionType: 'contact.propertyChange' },
      ]),
    );
  },
} satisfies Case;
