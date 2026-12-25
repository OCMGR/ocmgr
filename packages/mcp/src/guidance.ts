interface GuidanceTool {
  name: string;
  cli: string;
  route: string;
}
// Definitions register their vocabulary without importing the catalogue here:
// explore itself needs publicError while that catalogue is still initializing.
const vocabulary = new Map<string, GuidanceTool>();
export function registerToolGuidance(tool: GuidanceTool): void {
  vocabulary.set(tool.name, tool);
}

/**
 * Tools that share their name with a request parameter. An error that says
 * `segment_status` means the filter the caller typed, so it keeps its spelling.
 */
const PARAMETER_NAMES: ReadonlySet<string> = new Set(['segment_status']);

/** Surface vocabulary for authored guidance only, never graph or provider data. */
export function guidanceText(text: string, surface: 'rest' | 'mcp' | 'cli'): string {
  const tools = [...vocabulary.values()];
  const nameFor = (tool: (typeof tools)[number]) =>
    surface === 'rest' ? tool.route : surface === 'cli' ? tool.cli : tool.name;
  let result = text.replace(
    /docs\/events\.md(?:#[a-z-]+)?/g,
    'https://ocmgr.com/docs/events/destinations',
  );
  if (surface !== 'cli') {
    for (const tool of tools.sort((a, b) => b.cli.length - a.cli.length)) {
      const command = tool.cli.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      result = result.replace(
        // Explicit terminal recovery paths must remain terminal commands.
        new RegExp('`' + command + '(?: [^`]*)?`(?! at a terminal\\b)', 'g'),
        '`' + nameFor(tool) + '`',
      );
    }
  }
  if (surface !== 'mcp')
    result = result.replace(/\b[a-z]+(?:_[a-z]+)+\b/g, (name) => {
      const tool = PARAMETER_NAMES.has(name) ? undefined : vocabulary.get(name);
      return tool ? nameFor(tool) : name;
    });
  return result;
}
