/**
 * A HubSpot account, as far as a customer could see into it: contacts found by
 * the one unique property Datum writes. A property that a write leaves out keeps
 * what it had, which is why an old answer can stay there.
 */
type Properties = Record<string, string>;
interface Upsert {
  idProperty: string;
  id: string;
  properties: Properties;
}

export class FarCrm {
  readonly contacts = new Map<string, Properties>();

  receive(call: Record<string, unknown>): unknown {
    const { method, url, body } = call as {
      method: string;
      url: { url: string };
      body?: { data?: { inputs?: Upsert[] } };
    };
    const read = /\/crm\/v3\/objects\/contacts\/([0-9a-f-]{36})$/.exec(url.url);
    if (method === 'GET' && read) {
      const kept = this.contacts.get(read[1] as string);
      const names = String((call.queryParams as Properties | undefined)?.properties).split(',');
      const properties = Object.fromEntries(names.map((name) => [name, kept?.[name] ?? null]));
      return kept ? { status: 200, body: { id: '1', properties } } : { status: 404, body: {} };
    }
    if (method !== 'POST' || !url.url.endsWith('/crm/v3/objects/contacts/batch/upsert'))
      throw new Error(`Unexpected CRM request: ${method} ${url.url}`);
    const results = (body?.data?.inputs ?? []).map(({ idProperty, id, properties }) => {
      if (idProperty !== 'ocmgr_member_id') throw new Error(`Unexpected key ${idProperty}`);
      this.contacts.set(id, { ...this.contacts.get(id), ...properties });
      return { id: `contact-${id}` };
    });
    return { status: 200, body: { results } };
  }
}
