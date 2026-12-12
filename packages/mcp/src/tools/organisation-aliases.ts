import {
  aliasOrganisation,
  listOrganisationAliases,
  OrganisationChangeEffects,
  organisationChangeEffects,
  reviewSavepoint,
  unaliasOrganisation,
} from '@ocmgr/engine';
import { z } from 'zod';
import { ToolAccessError } from '../context.js';
import { TOOL_PRIVACY } from '../tool-privacy.js';
import { defineTool, READ, WRITE } from './shared.js';

const input = z.strictObject({
  canonical: z.string().trim().min(1),
  alias: z.string().trim().min(1),
});
const output = input.extend({ changed: z.boolean() });
export const alias_organisation = defineTool({
  name: 'alias_organisation',
  privacy: TOOL_PRIVACY.alias_organisation,
  title: 'Alias an organisation',
  description:
    'Admin: reversibly link an alternate key to a canonical company before derivation. Refuses chains.',
  input: input.extend({
    dry_run: z
      .boolean()
      .optional()
      .describe('Preview without saving the alias or emitting events.'),
  }),
  output: output.extend({
    dryRun: z.boolean().optional(),
    effects: OrganisationChangeEffects.optional(),
  }),
  annotations: WRITE('Alias an organisation', true),
  write: true,
  adminOnly: true,
  cli: 'ocmgr organisations alias',
  route: 'POST /v1/organisations/aliases',
  handler: (ctx, input) => {
    if (!ctx.adminEnabled)
      throw new ToolAccessError('FORBIDDEN', 'Organisation aliases require admin scope.');
    return ctx.run((tx) =>
      reviewSavepoint(tx, input.dry_run === true, async (nested) => {
        const effects = input.dry_run
          ? await organisationChangeEffects(nested, input.alias, true)
          : undefined;
        const result = await aliasOrganisation(nested, {
          canonical: input.canonical,
          alias: input.alias,
          actor: ctx.actor,
        });
        return { ...result, ...(input.dry_run ? { dryRun: true, effects } : {}) };
      }),
    );
  },
});
export const unalias_organisation = defineTool({
  name: 'unalias_organisation',
  privacy: TOOL_PRIVACY.unalias_organisation,
  title: 'Remove an organisation alias',
  description: 'Admin: end a link and derive the separate companies again. Keeps link history.',
  input,
  output,
  annotations: WRITE('Remove an organisation alias', true),
  write: true,
  adminOnly: true,
  cli: 'ocmgr organisations unalias',
  route: 'POST /v1/organisations/aliases/remove',
  handler: (ctx, input) => {
    if (!ctx.adminEnabled)
      throw new ToolAccessError('FORBIDDEN', 'Organisation aliases require admin scope.');
    return ctx.run((tx) => unaliasOrganisation(tx, { ...input, actor: ctx.actor }));
  },
});
export const list_organisation_aliases = defineTool({
  name: 'list_organisation_aliases',
  privacy: TOOL_PRIVACY.list_organisation_aliases,
  title: 'List organisation aliases',
  description: 'Live reversible links from alternate keys to canonical companies.',
  input: z.strictObject({}),
  output: z.object({ aliases: z.array(input.extend({ createdAt: z.string() })) }),
  annotations: READ('List organisation aliases'),
  write: false,
  cli: 'ocmgr organisations aliases',
  route: 'GET /v1/organisations/aliases',
  handler: (ctx) => ctx.run(listOrganisationAliases),
});
