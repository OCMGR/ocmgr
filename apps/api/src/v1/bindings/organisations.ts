import { TOOL_DEFINITIONS } from '@ocmgr/mcp';

import {
  bindTool,
  bool,
  filterTree,
  int,
  list,
  nested,
  object,
  only,
  organisationFilters,
  str,
} from './shared.js';

export const binding70 = bindTool(TOOL_DEFINITIONS.list_organisations, {
  method: 'GET',
  path: '/organisations',
  input: (c) => ({
    ...(filterTree(c) !== undefined ? { filter: filterTree(c) } : {}),
    ...only({ query: str(c, 'query'), cursor: str(c, 'cursor'), sort: str(c, 'sort') }),
    ...(int(c, 'limit') !== undefined ? { limit: int(c, 'limit') } : {}),
    ...nested('filters', organisationFilters(c)),
  }),
});

export const binding71 = bindTool(TOOL_DEFINITIONS.get_organisation, {
  method: 'GET',
  path: '/organisations/:id',
  provides: ['id'],
  input: (c) => ({
    id: c.req.param('id'),
    ...only({ cursor: str(c, 'cursor') }),
    ...(bool(c, 'team') !== undefined ? { team: bool(c, 'team') } : {}),
    ...(int(c, 'limit') !== undefined ? { limit: int(c, 'limit') } : {}),
  }),
});

export const binding72 = bindTool(TOOL_DEFINITIONS.tag_organisation, {
  method: 'POST',
  path: '/organisations/:id/tags',
  status: 201,
  provides: ['id'],
  input: (c, body) => ({ ...object(body, 'the request body'), id: c.req.param('id') }),
});

export const binding73 = bindTool(TOOL_DEFINITIONS.untag_organisation, {
  method: 'POST',
  path: '/organisations/:id/tags/remove',
  provides: ['id'],
  input: (c, body) => ({ ...object(body, 'the request body'), id: c.req.param('id') }),
});

export const binding74 = bindTool(TOOL_DEFINITIONS.export_organisations, {
  method: 'GET',
  path: '/export/organisations',
  csvAttachment: 'organisations.csv',
  input: (c) => ({
    ...only({ format: str(c, 'format') }),
    ...nested('filter', {
      ...(list(c, 'organisation_ids') !== undefined
        ? { organisation_ids: list(c, 'organisation_ids') }
        : {}),
      ...(filterTree(c) !== undefined ? { filter: filterTree(c) } : {}),
      ...only({ query: str(c, 'query'), sort: str(c, 'sort') }),
      ...nested('filters', organisationFilters(c)),
    }),
  }),
});

export const bindingAliasOrganisation = bindTool(TOOL_DEFINITIONS.alias_organisation, {
  method: 'POST',
  path: '/organisations/aliases',
  input: (_c, body) => object(body, 'the request body'),
});
export const bindingUnaliasOrganisation = bindTool(TOOL_DEFINITIONS.unalias_organisation, {
  method: 'POST',
  path: '/organisations/aliases/remove',
  input: (_c, body) => object(body, 'the request body'),
});
export const bindingListOrganisationAliases = bindTool(TOOL_DEFINITIONS.list_organisation_aliases, {
  method: 'GET',
  path: '/organisations/aliases',
  input: () => ({}),
});

export const bindingTagOrganisations = bindTool(TOOL_DEFINITIONS.tag_organisations, {
  method: 'POST',
  path: '/organisations/tags',
  input: (_c, body) => object(body, 'the request body'),
});
