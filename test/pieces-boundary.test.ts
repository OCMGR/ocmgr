import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { ROOT, read, workspacePackages } from './workspace.js';

describe('pieces licence and mapping gate', () => {
  it('imports no Activepieces engine, server or enterprise dependency', () => {
    for (const dir of workspacePackages()) {
      const manifest = read(`${dir}/package.json`);
      expect(manifest).not.toMatch(/@activepieces\/(?:engine|server|shared-ee|ee-)/);
    }
    for (const dir of ['host', 'runner']) {
      for (const file of readdirSync(join(ROOT, 'packages/pieces', dir, 'src')).filter((n) =>
        n.endsWith('.ts'),
      ))
        expect(read(`packages/pieces/${dir}/src/${file}`)).not.toMatch(
          /(?:from|import\()\s*['"]@activepieces\/(?:engine|server|shared-ee|ee-)/,
        );
    }
  });
  it('installs image pins after pruning all dependency directories', () => {
    const docker = read('Dockerfile');
    const prune = docker.indexOf('find . -name node_modules');
    const install = docker.indexOf('RUN node packages/pieces/host/dist/preinstall.js');
    expect(prune).toBeGreaterThan(-1);
    expect(install).toBeGreaterThan(prune);
    expect(docker).toContain('chown -R root:root /app/pieces');
    expect(docker.indexOf('RUN node packages/pieces/host/dist/image-check.js')).toBeGreaterThan(
      docker.indexOf('USER node'),
    );
  });
  it('documents every shipped mapping pin and no unreviewed kind', () => {
    const files = readdirSync(join(ROOT, 'packages/connectors/catalogue/pieces')).filter((n) =>
      n.endsWith('.yaml'),
    );
    expect(files).toHaveLength(7);
    const docs = read('packages/mcp/resources/connectors.md');
    for (const file of files) {
      // Parse as YAML to accept both YAML and JSON mappings.
      const mapping = parseYaml(read(`packages/connectors/catalogue/pieces/${file}`)) as {
        id: string;
        piece: { name: string; version: string };
      };
      expect(docs).toContain(`\`piece:${mapping.id}\``);
      expect(docs).toContain(`${mapping.piece.name}@${mapping.piece.version}`);
    }
  });

  /**
   * The write direction is a connector kind too, and the reader who has to
   * decide whether to run this code needs the same two facts about it:
   * which kind, and which pin.
   */
  it('documents every sink-only kind and its pin', () => {
    const docs = read('packages/mcp/resources/connectors.md');
    const ingest = readdirSync(join(ROOT, 'packages/connectors/catalogue/pieces'))
      .filter((n) => n.endsWith('.yaml'))
      .map(
        (n) =>
          (
            parseYaml(read(`packages/connectors/catalogue/pieces/${n}`)) as {
              piece: { name: string };
            }
          ).piece.name,
      );
    const sinks = readdirSync(join(ROOT, 'packages/connectors/catalogue/sinks')).filter((n) =>
      n.endsWith('.yaml'),
    );
    expect(sinks.length).toBeGreaterThan(0);
    for (const file of sinks) {
      const text = read(`packages/connectors/catalogue/sinks/${file}`);
      const adapter = /^ {2}adapter: ([a-z]+)$/m.exec(text)?.[1];
      if (adapter) {
        expect(['amplitude', 'segment', 'mixpanel', 'posthog', 'bigquery']).toContain(adapter);
        expect(text).toMatch(
          adapter === 'bigquery' ? /^ {2}kind: warehouse$/m : /^ {2}kind: analytics$/m,
        );
        expect(docs).toContain(`\`${adapter === 'posthog' ? 'posthog-analytics' : adapter}\``);
        expect(docs).toContain('reviewed host adapter');
        continue;
      }
      const piece = /^ {2}piece: '(@activepieces\/piece-[a-z0-9-]+)'$/m.exec(text)?.[1];
      const version = /^ {2}version: (\d+\.\d+\.\d+)$/m.exec(text)?.[1];
      expect(piece, `${file}: no piece in the sink header`).toBeDefined();
      // A piece an ingest mapping already pins is documented in the table above,
      // as the one kind it is.
      if (ingest.includes(piece as string)) continue;
      /*
       * Only a *member* mapping is asked for. Two sink mappings
       * can name one package — `salesforce` writes Contacts and
       * `salesforce-accounts` writes Accounts — and they share one connection
       * kind, one installed copy and one pin, so asking the docs for
       * `piece:salesforce-accounts` would be asking for a kind nothing mints
       * and for a second digest that must not exist.
       */
      const member = !/^subject: (organisation|activity)$/m.test(text);
      if (!member) continue;
      expect(docs).toContain(`\`piece:${file.slice(0, -5)}\``);
      expect(docs).toContain(`${piece}@${version}`);
    }
  });
});
