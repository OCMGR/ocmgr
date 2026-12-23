import { previewMemberErasure, RequestRefusedError } from '@ocmgr/engine';
import { z } from 'zod';
import { ToolAccessError } from '../context.js';
import { TOOL_PRIVACY } from '../tool-privacy.js';
import { defineTool } from './shared.js';

export const RedactMemberRequest = z.strictObject({
  member_id: z.uuid().describe('The exact canonical member ID to erase.'),
  confirm: z
    .boolean()
    .default(false)
    .describe(
      'False previews without erasing. True permanently erases the previewed member scope.',
    ),
  scope_version: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional()
    .describe(
      'The scopeVersion from a fresh preview. Required when confirm is true; changed identity/history scope is refused.',
    ),
  reason: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .optional()
    .describe('Required for erasure. Use a request or ticket reference, never personal details.'),
});
export const RedactMemberResponse = z.object({
  status: z.enum(['preview', 'erased']),
  memberId: z.uuid(),
  preview: z
    .object({
      memberId: z.uuid(),
      alreadyErased: z
        .boolean()
        .describe(
          'The erasure is already recorded. Confirming runs it again: it finishes any cleanup and downstream notice an interrupted run left. It also clears every Needs attention note again, including notes added since. It erases nothing else.',
        ),
      ownIdentities: z.number().int().nonnegative(),
      twinIdentities: z.number().int().nonnegative(),
      tombstonedMembers: z.number().int().nonnegative(),
      historicalMembers: z.number().int().nonnegative(),
      scopeVersion: z.string(),
    })
    .optional(),
  erasure: z
    .object({
      identities: z.number().int().nonnegative(),
      observations: z.number().int().nonnegative(),
      activityEvents: z.number().int().nonnegative(),
      auditId: z.uuid(),
      redactedAt: z.string(),
    })
    .optional(),
});

export const redact_member = defineTool({
  name: 'redact_member',
  privacy: TOOL_PRIVACY.redact_member,
  title: 'Preview or permanently erase a member',
  description:
    'Admin-only erasure. First call with confirm false (the default) to preview the canonical member, affected account/member counts and scopeVersion. Only after explicit owner approval, call with that exact member_id, scope_version, confirm true and a non-personal reason. Erasure permanently clears personal values and payloads, including attributed history and duplicate source accounts, while retaining structural IDs and audit records. It also clears the text of every Needs attention note in the workspace, because a note does not record whom it is about. Sinks that hold a copy receive erasure or dissolution deliveries, including disabled and archived sinks; disabled event destinations receive nothing. A changed scope is refused; preview again. A member merged away is refused with the id it merged into; confirm with the memberId the preview returns. A preview with alreadyErased true returns its own scopeVersion, and confirming it finishes an erasure that was interrupted (keys, labels and the downstream notice). This is not an unmerge, and it cannot be undone. It does not delete records at the original source.',
  input: RedactMemberRequest,
  output: RedactMemberResponse,
  annotations: {
    title: 'Preview or permanently erase a member',
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  write: true,
  adminOnly: true,
  cli: 'ocmgr members redact',
  route: 'POST /v1/members/{id}/erase',
  handler: async (ctx, input) => {
    if (!ctx.adminEnabled || !ctx.writeEnabled)
      throw new ToolAccessError(
        'FORBIDDEN',
        'Member erasure requires admin scope and an enabled write runtime. Nothing was erased.',
      );
    if (!input.confirm) {
      const preview = await ctx.run((tx) => previewMemberErasure(tx, input.member_id));
      return { status: 'preview' as const, memberId: preview.memberId, preview };
    }
    if (!input.scope_version || !input.reason)
      throw new RequestRefusedError(
        'USAGE',
        'Erasure requires the preview’s scope_version and a non-personal reason.',
      );
    if (!ctx.memberRedact)
      throw new RequestRefusedError('CONFIG', 'This runtime cannot execute member erasure.');
    const result = await ctx.memberRedact({
      memberId: input.member_id,
      reason: input.reason,
      expectedScopeVersion: input.scope_version,
    });
    return {
      status: 'erased' as const,
      memberId: result.memberId,
      erasure: {
        identities: result.identities,
        observations: result.observations,
        activityEvents: result.activityEvents,
        auditId: result.auditId,
        redactedAt: result.redactedAt,
      },
    };
  },
});
