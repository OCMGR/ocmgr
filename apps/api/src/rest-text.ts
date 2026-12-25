import { guidanceText, withoutTerminalAsides } from '@ocmgr/mcp';

/** Render OCMGR-authored guidance at the HTTP boundary, never stored content. */
export function restText(text: string): string {
  let result = withoutTerminalAsides(text)
    .replace(
      /Use explore with ocmgr\.help\("[^"]+"\) for the full schema\./g,
      'See GET /openapi.json for the request schema.',
    )
    .replace(/(?<!\s)\s*\(ADR \d[^()]*\)/g, '')
    .replace(/ADR \d+ declines/g, 'Datum declines')
    .replace(/ADR \d+/g, 'the data retention policy')
    .replace(/docs\/events\.md(?:#[a-z-]+)?/g, 'https://ocmgr.com/docs/events/destinations')
    .replace(/docs\/([a-z-]+)\.md/g, 'https://ocmgr.com/docs/$1')
    .replace(
      /no bot token is stored on connection ([^,; ]+);/g,
      'No bot token is stored on connection $1;',
    )
    .replace(/`ocmgr connection update [^`]+`/g, (command) =>
      command.includes(' --secret-file ')
        ? '`PATCH /v1/connections/{id}` with `credentials.token`'
        : command,
    )
    .replace(
      /`ocmgr reports update [^`]+--unpin`/g,
      '`PATCH /v1/reports/{id}` with `pinned: false`',
    )
    .replace(
      /`ocmgr custom-fields delete [^`]+--restore`/g,
      '`POST /v1/custom-fields/archive` with `field` and `archived: false`',
    )
    .replace(
      /`ocmgr workspace settings set --team-domains`/g,
      '`PATCH /v1/settings` with `teamDomains`',
    )
    .replace(/`ocmgr tags add <memberId> team`/g, '`POST /v1/members/{id}/tags` with `tag: "team"`')
    .replace(/`connection discover`/g, '`GET /v1/connections/{id}/discover`')
    .replace(
      /Send recorded history explicitly: `ocmgr events publish --since ([^ ]+) --dry-run --json`, then without --dry-run \(REST POST \/v1\/events\/publish with "since"; admin\)\./g,
      'Preview recorded history with POST /v1/events/publish and {"since":"$1","dry_run":true}, then send it with "dry_run":false (admin).',
    )
    .replaceAll(
      '`ocmgr events publish --since <ISO timestamp> --dry-run`',
      '`POST /v1/events/publish` with `since` and `dry_run: true`',
    )
    .replace(/--kind/g, 'kind')
    .replace(/--name/g, 'name')
    .replace(/Settings → API keys/g, 'Settings → Access');
  result = guidanceText(result, 'rest');
  return result;
}

/** Only operational replies contain guidance; graph content is never rewritten. */
export function restGuidance(tool: string, value: unknown): unknown {
  if (tool === 'publish_events') {
    if (value && typeof value === 'object' && 'hint' in value && typeof value.hint === 'string')
      return { ...value, hint: restText(value.hint) };
    return value;
  }
  if (
    ![
      'verify_connection',
      'connect_connection',
      'prepare_connection_webhook',
      'verify_sink',
      'get_setup_status',
      'list_routing_rules',
      'send_routing_test',
      'send_member_card',
      'send_organisation_card',
      'list_discovered_targets',
    ].includes(tool)
  )
    return value;
  const visit = (entry: unknown): unknown => {
    if (Array.isArray(entry)) return entry.map(visit);
    if (entry && typeof entry === 'object')
      return Object.fromEntries(
        Object.entries(entry).map(([key, child]) => [
          key,
          typeof child === 'string' && ['hint', 'message', 'reason', 'what_to_say'].includes(key)
            ? restText(child)
            : visit(child),
        ]),
      );
    return entry;
  };
  return visit(value);
}
