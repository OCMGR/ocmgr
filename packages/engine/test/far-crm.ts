/**
 * A HubSpot account, as far as a customer could see into it: contacts found by
 * the one unique property Datum writes. A property that a write leaves out keeps
 * what it had, which is why an old answer can stay there. Their staff type into
 * the same contacts.
 */
type Properties = Record<string, string>;
interface Upsert {
  idProperty: string;
  id: string;
  properties: Properties;
}

export class FarCrm {
  readonly contacts = new Map<string, Properties>();
  /** What staff typed and Datum has not written over since. */
  readonly typed = new Map<string, Properties>();
  /** Edits of theirs that Datum emptied. */
  readonly lost: { id: string; name: string; value: string }[] = [];
  private readonly sent = new Map<string, Properties>();
  private readonly past = new Map<string, string[]>();

  /** What Datum has ever written in one field of one contact. */
  before(id: string, name: string): readonly string[] {
    return this.past.get(`${id} ${name}`) ?? [];
  }

  /** The contact without what staff typed. */
  datums(id: string, contact: Properties): Properties {
    const typed = this.typed.get(id) ?? {};
    return Object.fromEntries(Object.entries(contact).filter(([name]) => !(name in typed)));
  }

  /** Somebody edits a contact. False when nobody could tell the edit from Datum's own value. */
  type(id: string, name: string, value: string): boolean {
    const contact = this.contacts.get(id);
    if (!contact || contact[name] === value || this.sent.get(id)?.[name] === value) return false;
    contact[name] = value;
    this.typed.set(id, { ...this.typed.get(id), [name]: value });
    return true;
  }

  private write(id: string, properties: Properties): void {
    // An erasure empties the name as well, and everything goes with it.
    const erasure = properties.ocmgr_name === '';
    const typed = { ...this.typed.get(id) };
    const sent = { ...this.sent.get(id) };
    for (const [name, value] of Object.entries(properties)) {
      if (value === '' && typed[name] !== undefined && !erasure)
        this.lost.push({ id, name, value: typed[name] });
      delete typed[name];
      if (value === '') delete sent[name];
      else {
        sent[name] = value;
        this.past.set(`${id} ${name}`, [...new Set([...this.before(id, name), value])]);
      }
    }
    this.typed.set(id, typed);
    this.sent.set(id, sent);
    this.contacts.set(id, { ...this.contacts.get(id), ...properties });
  }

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
    const write = /\/crm\/v3\/objects\/contacts\/batch\/(upsert|update)$/.exec(url.url)?.[1];
    if (method !== 'POST' || !write)
      throw new Error(`Unexpected CRM request: ${method} ${url.url}`);
    const results = (body?.data?.inputs ?? []).map(({ idProperty, id, properties }) => {
      if (idProperty !== 'ocmgr_member_id') throw new Error(`Unexpected key ${idProperty}`);
      if (write === 'update' && !this.contacts.has(id)) throw new Error(`No contact ${id}`);
      this.write(id, properties);
      return { id: `contact-${id}` };
    });
    return { status: 200, body: { results } };
  }
}
