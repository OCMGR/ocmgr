export interface MasterKey {
  id: string;
  key: Buffer;
}
export interface MasterKeys {
  active: MasterKey;
  all: ReadonlyMap<string, Buffer>;
}
export class VaultError extends Error {
  constructor(message = 'Vault authentication failed') {
    super(message);
    this.name = 'VaultError';
  }
}
/** Strict canonical base64; error text never includes key material. */
export function parseMasterKeys(value: string | undefined): MasterKeys {
  if (!value) throw new VaultError('OCMGR_MASTER_KEYS is required to use stored credentials');
  const all = new Map<string, Buffer>();
  for (const part of value.split(',')) {
    const match = /^([a-zA-Z0-9_-]+):([A-Za-z0-9+/]{43}=)$/.exec(part);
    if (!match?.[1] || !match[2]) throw new VaultError('Invalid OCMGR_MASTER_KEYS format');
    const [id, material] = [match[1], match[2]];
    const key = Buffer.from(material, 'base64');
    if (key.length !== 32 || key.toString('base64') !== material || all.has(id)) {
      throw new VaultError('Master keys must have unique IDs and canonical base64 32-byte keys');
    }
    all.set(id, key);
  }
  const first = all.entries().next().value;
  if (!first) throw new VaultError('At least one master key is required');
  return { active: { id: first[0], key: first[1] }, all };
}
