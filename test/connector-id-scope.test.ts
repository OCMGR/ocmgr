import { expect, it } from 'vitest';
import {
  CONNECTOR_KINDS,
  connectorDescriptor,
  describeConnector,
  REGISTRATIONS,
} from '../packages/connectors/registry/src/index.js';
import {
  CONNECTOR_INSTANCE_KEYS,
  canonicalInstanceValue,
  connectionIdNamespace,
  connectionIdScope,
  connectionInstance,
  connectorIdScope,
  idNamespaceSelectors,
  isSchemeDowngrade,
  sameConnectionInstance,
  sameInstanceValue,
} from '../packages/core/src/connector-id-scope.js';
import { allPieceMappings } from '../packages/pieces/host/src/index.js';

it('requires a declared id scope on every registration, including catalogue and fixture kinds', () => {
  const global = new Set([
    'github',
    'slack',
    'slack-export',
    'discord',
    'stackoverflow',
    'dev',
    'meetup',
    'luma',
    'piece:reddit',
    'piece:youtube',
  ]);
  for (const kind of CONNECTOR_KINDS) {
    const expected = global.has(kind) ? 'global' : 'instance';
    expect(REGISTRATIONS[kind]?.metadata.idScope, kind).toBe(expected);
    expect(connectorIdScope(kind), kind).toBe(expected);
    expect(connectorDescriptor(kind).idScope, kind).toBe(expected);
    expect(describeConnector(kind, 'https://ocmgr.test')?.idScope, kind).toBe(expected);
  }
  for (const mapping of allPieceMappings()) {
    const kind = `piece:${mapping.id}`;
    expect(CONNECTOR_KINDS).toContain(kind);
    expect(connectorDescriptor(kind).idScope, kind).toBe(global.has(kind) ? 'global' : 'instance');
  }
  expect(CONNECTOR_KINDS).not.toContain('reddit');
});

it('uses the selector over provenance and limits unknown compatibility rows to their connection', () => {
  expect(connectionIdScope({ kind: 'github', config: { connector: 'fixture-github' } })).toBe(
    'instance',
  );
  expect(connectionIdScope({ kind: 'slack', config: {} })).toBe('global');
  expect(connectionIdScope({ kind: 'generic', config: { connector: 'piece:reddit' } })).toBe(
    'global',
  );
  expect(connectionIdScope({ kind: 'generic', config: { connector: 'piece:hubspot' } })).toBe(
    'instance',
  );
  expect(connectionIdScope({ kind: 'csv', config: { connector: 'commonroom' } })).toBe('instance');
  expect(connectionIdScope({ kind: 'generic', config: { connector: 'commonroom-compat' } })).toBe(
    'instance',
  );
});

it('names one namespace per global id space, never a source kind other connectors share', () => {
  // Slack's two connectors, and a legacy row with no selector, are one namespace.
  expect(connectionIdNamespace({ kind: 'slack', config: {} })).toBe('slack');
  expect(connectionIdNamespace({ kind: 'slack', config: { connector: 'slack-export' } })).toBe(
    'slack',
  );
  expect(idNamespaceSelectors('slack').sort()).toEqual(['slack', 'slack-export']);
  // Reddit writes source kind `generic`, shared with every mapping and push.
  expect(connectionIdNamespace({ kind: 'generic', config: { connector: 'piece:reddit' } })).toBe(
    'piece:reddit',
  );
  expect(idNamespaceSelectors('piece:reddit')).toEqual(['piece:reddit']);
  expect(connectionIdNamespace({ kind: 'generic', config: { connector: 'generic' } })).toBeNull();
  expect(
    connectionIdNamespace({ kind: 'github', config: { connector: 'fixture-github' } }),
  ).toBeNull();
  for (const kind of CONNECTOR_KINDS) {
    const namespace = connectionIdNamespace({ kind, config: { connector: kind } });
    expect(namespace === null, kind).toBe(connectorDescriptor(kind).idScope === 'instance');
    if (namespace !== null) expect(idNamespaceSelectors(namespace), kind).toContain(kind);
  }
});

it('names an instance only by keys the connector also refuses to change', () => {
  for (const [kind, keys] of Object.entries(CONNECTOR_INSTANCE_KEYS)) {
    expect(connectorIdScope(kind), kind).toBe('instance');
    const scopeKeys = REGISTRATIONS[kind]?.implementation.identityScopeKeys ?? [];
    for (const key of keys) expect(scopeKeys, `${kind}.${key}`).toContain(key);
  }
  expect(
    connectionInstance({ kind: 'discourse', config: { baseUrl: 'https://Forum.example//' } }),
  ).toEqual({
    selector: 'discourse',
    values: { baseUrl: 'forum.example' },
  });
  // No instance in the config: the connection stays its own namespace.
  expect(connectionInstance({ kind: 'discourse', config: {} })).toBeNull();
  expect(connectionInstance({ kind: 'csv', config: { path: '/x.csv' } })).toBeNull();
  expect(connectionInstance({ kind: 'github', config: { org: 'acme' } })).toBeNull();
});

it('reads two spellings of one forum as one instance, and an alias as another', () => {
  const one = [
    'https://forum.example',
    'http://forum.example/',
    'https://www.Forum.example//',
    'http://www.forum.example:80',
    'https://forum.example:443/',
    ' \thttps://FORUM.example\n',
  ];
  for (const spelling of one)
    expect(canonicalInstanceValue(spelling), spelling).toBe('forum.example');
  expect(canonicalInstanceValue('https://forum.example/community/')).toBe(
    'forum.example/community',
  );
  // Different forums: another host, another port, another path, an alias.
  for (const other of [
    'https://other.example',
    'https://forum.example:8443',
    'https://forum.example/other',
    'https://community.forum.example',
  ])
    expect(canonicalInstanceValue(other), other).not.toBe('forum.example');
  expect(canonicalInstanceValue(' Community-42 ')).toBe('community-42');
  // Instance keys compare canonically; every other key stays exact.
  expect(
    sameInstanceValue('discourse', 'baseUrl', 'https://forum.example', 'http://www.forum.example/'),
  ).toBe(true);
  expect(
    sameInstanceValue('discourse', 'baseUrl', 'https://forum.example', 'https://b.example'),
  ).toBe(false);
  expect(sameInstanceValue('discourse', 'pageSize', 5, 5)).toBe(true);
  expect(sameInstanceValue('csv', 'path', '/X.csv', '/x.csv')).toBe(false);
});

it('compares Bettermode network IDs exactly for both connection edits and erasure namespaces', () => {
  const instance = (networkId: string) =>
    connectionInstance({ kind: 'bettermode', config: { networkId, region: 'us' } });
  const selected = instance('Community-Ab');
  expect(selected?.values.networkId).toBe('Community-Ab');
  for (const id of ['community-ab', 'Community-Ab/', ' Community-Ab']) {
    expect(instance(id)).not.toEqual(selected);
    expect(sameInstanceValue('bettermode', 'networkId', 'Community-Ab', id)).toBe(false);
  }
});

it('keeps path case and a query that names the instance, and never shares a tombstone across them', () => {
  // URL paths are case-sensitive: two sub-path forums differing only in case
  // are two forums; the host is still case-insensitive.
  expect(canonicalInstanceValue('https://Forum.example/Community/')).toBe(
    'forum.example/Community',
  );
  expect(
    sameInstanceValue(
      'discourse',
      'baseUrl',
      'https://forum.example/Community',
      'https://forum.example/community',
    ),
  ).toBe(false);
  // A query can name the instance (Vanilla's `index.php?p=/` form); a
  // fragment cannot.
  expect(canonicalInstanceValue('https://forum.example/index.php?p=/#top')).toBe(
    'forum.example/index.php?p=/',
  );
  expect(
    sameInstanceValue(
      'vanilla',
      'baseUrl',
      'https://forum.example/index.php?site=a',
      'https://forum.example/index.php?site=b',
    ),
  ).toBe(false);
  // The erasure scope uses the same comparison: lower-casing a path or
  // dropping a query can name another instance.
  const instance = (baseUrl: string) => {
    const found = connectionInstance({ kind: 'discourse', config: { baseUrl } });
    if (!found) throw new Error('no instance');
    return found;
  };
  expect(
    sameConnectionInstance(
      instance('https://forum.example/Community'),
      instance('https://forum.example/community'),
    ),
  ).toBe(false);
  expect(
    sameConnectionInstance(
      instance('https://forum.example/index.php?site=a'),
      instance('https://forum.example/index.php'),
    ),
  ).toBe(false);
  expect(
    sameConnectionInstance(
      instance('https://forum.example/index.php?site=a'),
      instance('https://forum.example/index.php?site=b'),
    ),
  ).toBe(false);
  expect(
    sameConnectionInstance(
      instance('https://www.forum.example/Community/'),
      instance('http://forum.example:80/Community'),
    ),
  ).toBe(true);
  expect(
    sameConnectionInstance(
      instance('https://forum.example/a'),
      instance('https://forum.example/b'),
    ),
  ).toBe(false);
  expect(
    sameConnectionInstance(instance('https://forum.example'), {
      ...instance('https://forum.example'),
      selector: 'vanilla',
    }),
  ).toBe(false);
  expect(isSchemeDowngrade('https://forum.example', 'http://forum.example')).toBe(true);
  expect(isSchemeDowngrade(' HTTPS://forum.example', 'HTTP://forum.example')).toBe(true);
  expect(isSchemeDowngrade('http://forum.example', 'https://forum.example')).toBe(false);
  expect(isSchemeDowngrade('https://forum.example', 'https://forum.example/')).toBe(false);
  expect(isSchemeDowngrade('community-42', 'community-42')).toBe(false);
});
