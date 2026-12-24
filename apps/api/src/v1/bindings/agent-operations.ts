import { TOOL_DEFINITIONS } from '@ocmgr/mcp';
import { bindTool, int, object, only, str } from './shared.js';
export const operationBindings = [
  bindTool(TOOL_DEFINITIONS.list_outcomes, {
    method: 'GET',
    path: '/outcomes',
    input: (c) => only({ days: int(c, 'days') }),
  }),
  bindTool(TOOL_DEFINITIONS.preview_outcome, {
    method: 'POST',
    path: '/outcomes/preview',
    scope: 'admin',
    input: (_c, body) => only({ ...object(body, 'request') }),
  }),
  bindTool(TOOL_DEFINITIONS.save_outcome, {
    method: 'POST',
    path: '/outcomes',
    scope: 'admin',
    input: (_c, body) => only({ ...object(body, 'request') }),
  }),
  bindTool(TOOL_DEFINITIONS.get_outcome_report, {
    method: 'GET',
    path: '/outcomes/:id',
    provides: ['id'],
    input: (c) =>
      only({
        id: c.req.param('id'),
        days: int(c, 'days'),
        revision: int(c, 'revision'),
        measured: str(c, 'measured'),
        group: int(c, 'group'),
        timing: str(c, 'timing'),
        state: str(c, 'state'),
        member: str(c, 'member'),
        cursor: str(c, 'cursor'),
        limit: int(c, 'limit'),
      }),
  }),
  bindTool(TOOL_DEFINITIONS.list_signal_webhooks, {
    method: 'GET',
    path: '/signal-webhooks',
    scope: 'admin',
    input: (c) =>
      only({
        hook: str(c, 'hook'),
        state: str(c, 'state'),
        cursor: str(c, 'cursor'),
        limit: int(c, 'limit'),
      }),
  }),
  bindTool(TOOL_DEFINITIONS.create_signal_webhook, {
    method: 'POST',
    path: '/signal-webhooks',
    scope: 'admin',
    input: (_c, body) => only({ ...object(body, 'request') }),
  }),
  bindTool(TOOL_DEFINITIONS.manage_signal_webhook, {
    method: 'POST',
    path: '/signal-webhooks/manage',
    scope: 'admin',
    input: (_c, body) => only({ ...object(body, 'request') }),
  }),

  bindTool(TOOL_DEFINITIONS.list_gateway_actions, {
    method: 'GET',
    path: '/gateway-servers/:id/actions',
    provides: ['id'],
    input: (c) => only({ id: c.req.param('id') }),
  }),
  bindTool(TOOL_DEFINITIONS.propose_gateway_policy, {
    method: 'POST',
    path: '/gateway-servers/:id/requests',
    provides: ['id'],
    input: (c, body) => only({ ...object(body, 'request'), id: c.req.param('id') }),
  }),
  bindTool(TOOL_DEFINITIONS.get_gateway_request, {
    method: 'GET',
    path: '/gateway-requests/:id',
    provides: ['id'],
    input: (c) => only({ id: c.req.param('id') }),
  }),
  bindTool(TOOL_DEFINITIONS.decide_gateway_request, {
    method: 'POST',
    path: '/gateway-requests/:id/decision',
    provides: ['id'],
    scope: 'admin',
    input: (c, body) => only({ ...object(body, 'request'), id: c.req.param('id') }),
  }),
  bindTool(TOOL_DEFINITIONS.configure_workflow_reporting, {
    method: 'PUT',
    path: '/events/subscriptions/:id/reporting',
    provides: ['id'],
    input: (c, body) => only({ ...object(body, 'request'), id: c.req.param('id') }),
  }),
  bindTool(TOOL_DEFINITIONS.start_workflow_run, {
    method: 'POST',
    path: '/workflow-runs',
    input: (_c, body) => only({ ...object(body, 'request') }),
  }),
  bindTool(TOOL_DEFINITIONS.decide_run_link, {
    method: 'POST',
    path: '/workflow-runs/:id/link',
    provides: ['id'],
    scope: 'admin',
    input: (c, body) => only({ ...object(body, 'request'), id: c.req.param('id') }),
  }),
  bindTool(TOOL_DEFINITIONS.list_run_link_addresses, {
    method: 'GET',
    path: '/run-link-addresses',
    scope: 'admin',
    input: () => ({}),
  }),
  bindTool(TOOL_DEFINITIONS.update_run_link_address, {
    method: 'PATCH',
    path: '/run-link-addresses/:id',
    provides: ['id'],
    scope: 'admin',
    input: (c, body) => only({ ...object(body, 'request'), id: c.req.param('id') }),
  }),
  bindTool(TOOL_DEFINITIONS.automation_callback, {
    method: 'POST',
    path: '/automations/callback',
    input: (_c, body) => only({ ...object(body, 'request') }),
  }),
  bindTool(TOOL_DEFINITIONS.report_workflow_progress, {
    method: 'POST',
    path: '/workflow-runs/:run_id/updates',
    provides: ['run_id'],
    input: (c, body) => only({ ...object(body, 'request'), run_id: c.req.param('run_id') }),
  }),
  bindTool(TOOL_DEFINITIONS.get_workflow_run, {
    method: 'GET',
    path: '/workflow-runs/:id',
    provides: ['id'],
    input: (c) => only({ id: c.req.param('id') }),
  }),
  bindTool(TOOL_DEFINITIONS.list_member_timeline, {
    method: 'GET',
    path: '/members/:id/timeline',
    provides: ['id'],
    input: (c) =>
      only({
        id: c.req.param('id'),
        record_type: str(c, 'record_type'),
        cursor: str(c, 'cursor'),
        limit: int(c, 'limit'),
      }),
  }),
  bindTool(TOOL_DEFINITIONS.list_automations, {
    method: 'GET',
    path: '/automations',
    input: (c) =>
      only({
        id: str(c, 'id'),
        workflow_id: str(c, 'workflow_id'),
        workflow: str(c, 'workflow'),
        executor: str(c, 'executor'),
        origin: str(c, 'origin'),
        state: str(c, 'state'),
        since: str(c, 'since'),
        until: str(c, 'until'),
        cursor: str(c, 'cursor'),
        limit: int(c, 'limit'),
      }),
  }),
  bindTool(TOOL_DEFINITIONS.list_community_actions, {
    method: 'GET',
    path: '/community-actions',
    input: (c) =>
      only({
        record_type: str(c, 'record_type'),
        provider: str(c, 'provider'),
        until: str(c, 'until'),
        member_id: str(c, 'member_id'),
        kind: str(c, 'kind'),
        state: str(c, 'state'),
        actor: str(c, 'actor'),
        evidence: str(c, 'evidence'),
        since: str(c, 'since'),
        limit: int(c, 'limit'),
        cursor: str(c, 'cursor'),
      }),
  }),
  bindTool(TOOL_DEFINITIONS.get_community_action, {
    method: 'GET',
    path: '/community-actions/:id',
    provides: ['id'],
    input: (c) => only({ id: c.req.param('id') }),
  }),
  bindTool(TOOL_DEFINITIONS.report_community_action, {
    method: 'POST',
    path: '/community-actions',
    input: (_c, body) => only({ ...object(body, 'request') }),
  }),
  bindTool(TOOL_DEFINITIONS.list_attention_items, {
    method: 'GET',
    path: '/attention',
    input: (c) =>
      only({
        kind: str(c, 'kind'),
        state: str(c, 'state'),
        area: str(c, 'area'),
        connection_id: str(c, 'connection_id'),
        assignee: str(c, 'assignee'),
        service: str(c, 'service'),
        limit: int(c, 'limit'),
        cursor: str(c, 'cursor'),
      }),
  }),
  bindTool(TOOL_DEFINITIONS.get_attention_summary, {
    method: 'GET',
    path: '/attention/summary',
    input: (_c) => only({}),
  }),
  bindTool(TOOL_DEFINITIONS.get_attention_item, {
    method: 'GET',
    path: '/attention/:id',
    provides: ['id'],
    input: (c) => only({ id: c.req.param('id') }),
  }),
  bindTool(TOOL_DEFINITIONS.triage_issue, {
    method: 'POST',
    path: '/attention/issues/:id',
    provides: ['id'],
    input: (c, body) => only({ ...object(body, 'request'), id: c.req.param('id') }),
  }),
  bindTool(TOOL_DEFINITIONS.get_attention_preferences, {
    method: 'GET',
    path: '/attention-notifications',
    input: (c) => only({ target: str(c, 'target') }),
  }),
  bindTool(TOOL_DEFINITIONS.set_attention_preferences, {
    method: 'PUT',
    path: '/attention-notifications',
    input: (_c, body) => only({ ...object(body, 'request') }),
  }),
];
