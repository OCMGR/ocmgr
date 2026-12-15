import type { Connector } from '@ocmgr/core';
import { verificationFailure, verificationGuidance } from '@ocmgr/core';
import { commonRoomRestSource, MigrationSourceError } from '@ocmgr/engine';
import { z } from 'zod';
export const CommonRoomConfig = z.strictObject({
  connector: z.literal('commonroom').optional(),
  sourceWorkspace: z.string().min(1).max(2048),
});
export const commonRoomConnector: Connector<z.infer<typeof CommonRoomConfig>, null> = {
  name: 'commonroom',
  source: 'csv',
  configSchema: CommonRoomConfig,
  cursorSchema: z.null(),
  setup: {
    auth: { kind: 'secret' },
    inputs: [
      { name: 'sourceWorkspace', label: 'Common Room room ID', kind: 'string', required: true },
      {
        name: 'apiToken',
        label: 'Common Room REST API token (optional for MCP or files)',
        kind: 'secret',
        required: false,
      },
    ],
    humanSteps: [
      {
        human_url: 'https://ocmgr.com/docs/getting-started/from-common-room',
        what_to_say:
          'Enter your exact Common Room room ID in Common Room room ID, and a REST API token if you have one. Then inspect the migration from your terminal or agent before importing anything (ocmgr migration inspect).',
      },
    ],
    verify: {
      description:
        'Verify REST workspace access, or report that MCP/file access needs migration inspect.',
    },
  },
  async verify(ctx) {
    if (!ctx.credentials.apiToken)
      return {
        ok: false,
        message: verificationGuidance.commonroom.inspect,
        details: {},
      };
    try {
      const actual = await commonRoomRestSource({ token: ctx.credentials.apiToken }).workspace();
      return {
        ok: actual === ctx.config.sourceWorkspace,
        message:
          actual === ctx.config.sourceWorkspace
            ? 'Common Room workspace verified. Inspect dataset access before migration.'
            : verificationGuidance.commonroom.workspace,
        details: {},
      };
    } catch (error) {
      const reasons = {
        auth: 'unauthorized',
        permission: 'forbidden',
        rate_limit: 'limit',
        network: 'network',
        contract: 'response',
        workspace: 'unknown',
      } as const;
      return {
        ok: false,
        message: verificationFailure(
          'commonroom',
          error,
          error instanceof MigrationSourceError ? reasons[error.kind] : undefined,
        ),
        details: {},
      };
    }
  },
  async discover() {
    return { streams: [] };
  },
  async backfill() {
    throw new Error(
      'Use ocmgr migration; Common Room history requires reconciliation and silent import.',
    );
  },
};
