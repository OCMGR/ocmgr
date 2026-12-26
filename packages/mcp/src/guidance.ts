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

/**
 * Authored guidance often adds what to type at a terminal: "(--reason)",
 * "(CLI: `ocmgr connection verify <id>`)". Over REST and MCP the sentence is
 * complete without it, and a flag there names nothing.
 */
export function withoutTerminalAsides(text: string): string {
  return text
    .replace(/(?<!\s)\s*\(CLI: [^()]*\)/g, '')
    .replace(/; CLI: `[^`]*`/g, '')
    .replace(/(?<!\s)\s*\(`?--[a-z-]+`?\)/g, '')
    .replace(/\(`--[a-z-]+`, or ([^()]*)\)/g, '($1)')
    .replace(/, or `--[a-z-]+` at a terminal/g, '')
    .replace(/; at a terminal use --[^.;]*\./g, '.');
}

/** An argument authored guidance writes after a command that is not in backticks. */
const BARE_ARGUMENT = `(?: (?:<[^<>]+>|[0-9a-f]{8}-[0-9a-f-]{27}|--config '[^']*'|--[a-z-]+(?: <[^<>]+>)?))*`;

/** The settings a rendered command carried: without them the route says nothing. */
function withConfig(target: string, command: string): string {
  const config = command.match(/--config '([^']*)'/)?.[1];
  return config === undefined ? target : `${target} with \`{"config":${config}}\``;
}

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
    result = withoutTerminalAsides(result);
    for (const tool of tools.sort((a, b) => b.cli.length - a.cli.length)) {
      const command = tool.cli.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      result = result.replace(
        new RegExp(
          `\`${command}(?: [^\`]*)?\`|(?<![\`\\w])${command}(?![\\w-])${BARE_ARGUMENT}`,
          'g',
        ),
        (match, offset: number, whole: string) =>
          // Explicit terminal recovery paths must remain terminal commands.
          whole.startsWith(' at a terminal', offset + match.length) ||
          /\bat a terminal: `?$/i.test(whole.slice(0, offset))
            ? match
            : withConfig(`\`${nameFor(tool)}\``, match),
      );
    }
    result = result.replace(/--cursor null/g, 'cursor: null');
  }
  if (surface !== 'mcp')
    result = result.replace(/(?<!\b(?:config|credentials)\.)\b[a-z]+(?:_[a-z]+)+\b/g, (name) => {
      const tool = PARAMETER_NAMES.has(name) ? undefined : vocabulary.get(name);
      return tool ? nameFor(tool) : name;
    });
  // "the tool or its command" names one route twice once both are rendered.
  if (surface === 'rest')
    result = result
      .replace(
        'Give the records to push as `payload`.',
        'Send the records to push as the JSON request body.',
      )
      .replace(
        /(`?)((?:GET|POST|PUT|PATCH|DELETE) \/v1\/[\w/{}:-]+)\1(?:,? or `?\2(?![\w/{}:-])`?| \(`?\2(?![\w/{}:-])`?\))/g,
        '$1$2$1',
      );
  return result;
}
