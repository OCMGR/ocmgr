import { defineConfig } from 'vitest/config';
import { workspaceAliases } from '../../scripts/workspace-aliases.mjs';

/** Checks that need no database and no CLI build. */
const UNIT = [
  'test/expected.test.ts',
  'test/feedback-email.test.ts',
  'test/mcp-events.test.ts',
  'test/held-contract.test.ts',
  'test/create-workspace.test.ts',
  'test/db-statements.test.ts',
  'test/scim.test.ts',
  'test/tool-order.test.ts',
  'test/sso.test.ts',
  'test/trusted-issuers.test.ts',
  'test/enterprise-clients.test.ts',
  'test/act-token-comparison.test.ts',
  'test/act-sandbox.test.ts',
  'test/gateway.test.ts',
  'test/stdio-guidance.test.ts',
  'test/agent-privacy-input.test.ts',
  'test/agent-privacy-classification.test.ts',
  'test/agent-privacy-projection.test.ts',
  'test/workflow-prompts.test.ts',
  'test/contract-surface.test.ts',
  'test/members-admin-contract.test.ts',
  'test/agent-surface.test.ts',
  'test/hosted-guidance.test.ts',
  'test/admin-access.test.ts',
  'test/docs-reference.test.ts',
  'test/tool-list.test.ts',
  'test/portable-schemas.test.ts',
  'test/explore-sandbox.test.ts',
  'test/explore-policy.test.ts',
  'test/hosted-protocol.test.ts',
  'test/chart-app.test.ts',
  'test/my-workspaces.test.ts',
  'test/sink-deliveries-read.test.ts',
  'test/input-messages.test.ts',
];

export default defineConfig({
  resolve: { alias: workspaceAliases() },
  test: {
    name: '@ocmgr/mcp',
    projects: [
      {
        extends: true,
        test: { name: 'unit', include: UNIT, environment: 'node' },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          include: ['test/**/*.test.ts'],
          exclude: UNIT,
          environment: 'node',
          // Reuse db's container: one Postgres 17 per test run, or $DATABASE_URL.
          globalSetup: ['../db/test/global-setup.ts', '../../test/binary-setup.ts'],
          // A query sent to a busy pg client fails the file.
          setupFiles: ['../db/test/pg-concurrency-guard.ts'],
          testTimeout: 180_000,
          hookTimeout: 300_000,
        },
      },
    ],
  },
});
