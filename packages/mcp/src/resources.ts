/**
 * `ocmgr://docs/{setup,connectors,api}` — the product's own instructions,
 * served to whatever agent connected to it.
 *
 * Local stdio serves the operator docs; hosted connections serve the end-user
 * variants in `docs/hosted-mcp/`, with published guides as their fallback.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface DocResource {
  uri: string;
  name: string;
  title: string;
  description: string;
  /** File under the docs directory. */
  file: string;
  /** Published fallback for hosted resources. */
  publishedUrl?: string;
}

export const DOC_RESOURCES: DocResource[] = [
  {
    uri: 'ocmgr://docs/setup',
    name: 'setup',
    title: 'Setting Datum up',
    description:
      'Install and configure an instance end to end: database, workspace, connections, first ingest, matching, and connecting this MCP server to a client. The human steps are only the vendor clicks.',
    file: 'setup.md',
  },
  {
    uri: 'ocmgr://docs/connectors',
    name: 'connectors',
    title: 'Connectors and what each one gives you',
    description:
      'The available sources, the credentials each needs, and what they contribute to matching — including why a Slack export alone leaves every duplicate account in the review queue.',
    file: 'connectors.md',
  },
  {
    uri: 'ocmgr://docs/api',
    name: 'api',
    title: 'The API surface: tools, CLI, REST',
    description:
      'Every capability with its MCP tool, CLI command and (from Phase 2) REST route, plus the error contract and what each surface will and will not return.',
    file: 'api.md',
  },
];

/** Hosted variants retain the stable URIs without exposing operator instructions. */
export const HOSTED_DOC_RESOURCES: DocResource[] = [
  {
    uri: 'ocmgr://docs/setup',
    name: 'setup',
    title: 'Start with your connected workspace',
    description: 'Confirm your workspace, connect sources and review members through MCP.',
    file: 'hosted-mcp/setup.md',
    publishedUrl: 'https://ocmgr.com/docs/getting-started/start-guide',
  },
  {
    uri: 'ocmgr://docs/connectors',
    name: 'connectors',
    title: 'Connect sources through MCP',
    description:
      'Find connector inputs, store credentials, verify and import data in a hosted workspace.',
    file: 'hosted-mcp/connectors.md',
    publishedUrl: 'https://ocmgr.com/docs/sources/connect',
  },
  {
    uri: 'ocmgr://docs/api',
    name: 'api',
    title: 'Use the hosted MCP connection',
    description: 'Discover tools and schemas, understand access, and use event workflows.',
    file: 'hosted-mcp/api.md',
    publishedUrl: 'https://ocmgr.com/docs/agents/mcp',
  },
];

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * Where the docs live.
 *
 * Checked in order: an explicit directory, `OCMGR_DOCS_DIR`, the
 * repository root relative to this module (which covers both `src/` under
 * vitest and `dist/` after a build), then `docs/` under the working directory.
 * The first that exists wins; when none does the resource read explains that
 * rather than throwing.
 */
export function resolveDocsDir(explicit?: string): string | undefined {
  const candidates = [
    explicit,
    process.env.OCMGR_DOCS_DIR,
    resolve(HERE, '..', '..', '..', 'docs'),
    resolve(HERE, '..', '..', '..', '..', 'docs'),
    resolve(process.cwd(), 'docs'),
  ].filter((c): c is string => c !== undefined && c !== '');
  return candidates.find((c) => existsSync(c));
}

export function readDoc(resource: DocResource, docsDir: string | undefined): string {
  if (
    resource.publishedUrl &&
    (docsDir === undefined || !existsSync(join(docsDir, resource.file)))
  ) {
    return `# ${resource.title}\n\nRead the published guide at ${resource.publishedUrl}. Use explore with ocmgr.help(name) for tool inputs and outputs.\n`;
  }
  if (docsDir === undefined) {
    return `# ${resource.title}\n\nThis server could not find its docs directory. Set OCMGR_DOCS_DIR to the \`docs/\` folder of a Datum checkout, or read them at https://github.com/OCMGR/ocmgr/tree/main/docs.\n`;
  }
  const path = join(docsDir, resource.file);
  if (!existsSync(path)) {
    return `# ${resource.title}\n\n\`${resource.file}\` is not in ${docsDir}. Read it at https://github.com/OCMGR/ocmgr/tree/main/docs/${resource.file}.\n`;
  }
  return readFileSync(path, 'utf8');
}
