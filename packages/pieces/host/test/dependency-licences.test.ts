import { readFileSync } from 'node:fs';
import { loadSinkCatalogue } from '@ocmgr/connector-catalogue';
import { expect, it } from 'vitest';
import { pieceMappings } from '../src/catalogue.js';
import { sameLicence } from '../src/install.js';

// Hand-recorded npm manifest excerpts for offline CI, not a live npm check.
// This proves agreement with the fixture only. Each override's reason must name
// name@version (asserted below), tying the reviewed rationale to that recorded pin.
// A no-cache Docker build installs the real pinned packages and walks their
// resolved dependency licences; check the seven installed lines, not only exit 0.
const manifests = JSON.parse(
  readFileSync(new URL('./fixtures/dependency-licences.json', import.meta.url), 'utf8'),
) as Record<string, { name: string; version: string; license: string }>;
it('every dependency override agrees with its hand-recorded pinned manifest', () => {
  const headers = [
    ...[...loadSinkCatalogue().byId.values()].map((mapping) => mapping.sink),
    ...pieceMappings().map((mapping) => mapping.piece),
  ];
  for (const header of headers) {
    for (const [name, override] of Object.entries(header.licence_override?.dependencies ?? {})) {
      const manifest = manifests[name];
      expect(manifest, `record the published manifest for ${name}`).toBeDefined();
      expect(manifest?.name).toBe(name);
      expect(sameLicence(manifest?.license ?? '', override.licence), name).toBe(true);
      expect(override.reason).toContain(`${name}@${manifest?.version}`);
    }
  }
});
