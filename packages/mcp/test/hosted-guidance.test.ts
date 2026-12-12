import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { hostedSetupSteps } from '../src/hosted-guidance.js';
import { HOSTED_DOC_RESOURCES, readDoc } from '../src/resources.js';
import { createMcpServer } from '../src/server.js';

const id = '00000000-0000-4000-8000-000000000001';

describe('hosted workspace guidance', () => {
  it('keeps missing hosted resource fallbacks actionable without a terminal', () => {
    for (const resource of HOSTED_DOC_RESOURCES) {
      expect(readDoc(resource, '/missing-docs')).toContain(resource.publishedUrl);
      expect(readDoc(resource, undefined)).not.toMatch(/OCMGR_DOCS_DIR|github.com/);
    }
  });
  it('uses an existing connection id when describing setup status', () => {
    const steps = hostedSetupSteps('generic', [], 'https://ocmgr.example', id);
    expect(steps[0]?.what_to_say).toContain(`update_connection with id ${id}`);
    expect(steps[0]?.what_to_say).toContain('verify_connection');
  });
  it('serves hosted resources and workflow prompts, retaining local setup on stdio', async () => {
    for (const hosted of [true, false]) {
      const server = createMcpServer(
        {
          workspaceId: id,
          publicUrl: 'https://ocmgr.example',
          actor: { type: 'api', id },
          writeEnabled: false,
          adminEnabled: false,
          run: async () => {
            throw new Error('No database');
          },
        },
        hosted ? { hostedScopes: ['read'], workspaceName: 'Docs test' } : {},
      );
      const client = new Client({ name: 'test', version: '1' });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(a), client.connect(b)]);
      try {
        const prompts = (await client.listPrompts()).prompts.map((p) => p.name);
        expect(prompts.includes('setup_ocmgr')).toBe(!hosted);
        expect(prompts.filter((p) => p.startsWith('workflow_'))).toHaveLength(6);
        if (hosted) {
          expect(client.getInstructions()).toContain('Connected workspace: "Docs test"');
          expect(client.getInstructions()).toContain(id);
          expect(client.getInstructions()).toContain('live scopes (read)');
          expect(client.getInstructions()).toContain('Output schemas are available');
          expect(client.getInstructions()).toContain('ocmgr.help(name) or ?tools=full');
          for (const resource of (await client.listResources()).resources) {
            // The chart view is an MCP Apps page, not a docs page.
            if (resource.uri.startsWith('ui://')) continue;
            const content = JSON.stringify(await client.readResource({ uri: resource.uri }));
            expect(content).toContain('https://ocmgr.com/docs/');
            expect(content).not.toMatch(/ADR \d|packages\/|DATABASE_URL|psql|OCMGR_MCP_WRITE/);
          }
          const described = await client.callTool({
            name: 'describe_connector',
            arguments: { kind: 'generic' },
          });
          const content = JSON.stringify(described.structuredContent);
          expect(content).toContain('create_connection');
          expect(content).toContain('verify_connection');
          expect(content).toContain('prepare_connection_webhook');
          expect(content).not.toContain('<PUBLIC_URL>');
          expect(content).not.toContain('press Verify');
        }
      } finally {
        await client.close();
        await server.close();
      }
    }
  });
});

it.each(['standard', 'masked', 'pseudonymous'] as const)(
  'describes agent privacy %s at initialization',
  async (agentPrivacy) => {
    const server = createMcpServer(
      {
        workspaceId: id,
        actor: { type: 'system' },
        writeEnabled: false,
        adminEnabled: false,
        run: async () => {
          throw new Error('No database');
        },
      },
      { agentPrivacy, toolListMode: 'full' },
    );
    const client = new Client({ name: 'privacy-test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    try {
      const instructions = client.getInstructions() ?? '';
      if (agentPrivacy === 'standard') expect(instructions).not.toContain('Agent privacy is');
      if (agentPrivacy === 'masked') expect(instructions).toContain('emails_masked');
      if (agentPrivacy === 'pseudonymous') {
        expect(instructions).toContain('{{datum:<member id>}}');
        expect(instructions).toContain('pseudonymisation, not anonymisation');
        expect(instructions).toContain('never values');
      }
    } finally {
      await client.close();
      await server.close();
    }
  },
);
