import { TOOL_DEFINITIONS } from '@ocmgr/mcp';
import { bindTool } from './shared.js';
export const ssoBindings = [
  bindTool(TOOL_DEFINITIONS.get_scim_connection, {
    method: 'GET',
    path: '/sso/scim',
    scope: 'admin',
    input: () => ({}),
  }),
  bindTool(TOOL_DEFINITIONS.create_scim_connection, {
    method: 'POST',
    path: '/sso/scim',
    scope: 'admin',
    input: (_c, body) => body,
  }),
  bindTool(TOOL_DEFINITIONS.rotate_scim_token, {
    method: 'POST',
    path: '/sso/scim/rotate',
    optionalBody: true,
    scope: 'admin',
    input: () => ({}),
  }),
  bindTool(TOOL_DEFINITIONS.revoke_scim_token, {
    method: 'POST',
    path: '/sso/scim/revoke',
    scope: 'admin',
    input: (_c, body) => body,
  }),
  bindTool(TOOL_DEFINITIONS.remove_scim_connection, {
    method: 'DELETE',
    path: '/sso/scim',
    scope: 'admin',
    input: () => ({}),
  }),
  bindTool(TOOL_DEFINITIONS.list_sso_domains, {
    method: 'GET',
    path: '/sso/domains',
    scope: 'admin',
    input: () => ({}),
  }),
  bindTool(TOOL_DEFINITIONS.add_sso_domain, {
    method: 'POST',
    path: '/sso/domains',
    scope: 'admin',
    input: (_c, body) => body,
  }),
  bindTool(TOOL_DEFINITIONS.verify_sso_domain, {
    method: 'POST',
    path: '/sso/domains/:domain/verify',
    optionalBody: true,
    provides: ['domain'],
    scope: 'admin',
    input: (c) => ({ domain: c.req.param('domain') }),
  }),
  bindTool(TOOL_DEFINITIONS.remove_sso_domain, {
    method: 'DELETE',
    path: '/sso/domains/:domain',
    provides: ['domain'],
    scope: 'admin',
    input: (c) => ({ domain: c.req.param('domain') }),
  }),
  bindTool(TOOL_DEFINITIONS.get_sso_provider, {
    method: 'GET',
    path: '/sso/provider',
    scope: 'admin',
    input: () => ({}),
  }),
  bindTool(TOOL_DEFINITIONS.set_sso_provider, {
    method: 'PUT',
    path: '/sso/provider',
    scope: 'admin',
    input: (_c, body) => body,
  }),
  bindTool(TOOL_DEFINITIONS.remove_sso_provider, {
    method: 'DELETE',
    path: '/sso/provider',
    scope: 'admin',
    input: () => ({}),
  }),
  bindTool(TOOL_DEFINITIONS.test_sso_provider, {
    method: 'POST',
    path: '/sso/provider/test',
    optionalBody: true,
    scope: 'admin',
    input: () => ({}),
  }),
];
