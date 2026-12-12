/**
 * `setup_ocmgr`: the prompt a person picks in their client when they want
 * the agent to install and configure an instance.
 *
 * It is deliberately a plan rather than a script. The agent has the CLI, the
 * tools and `ocmgr://docs/setup`; what it needs from us is the order of
 * operations, the two or three things that are easy to get wrong (a Slack
 * export has no email addresses; keys must be rebuilt before matching), and
 * permission to stop and hand a vendor click back to the human.
 */
import { z } from 'zod';

export const SETUP_PROMPT_ARGS = {
  community: z
    .string()
    .optional()
    .describe(
      'What the community is called, e.g. "Hookdeck developers". Used for the workspace name.',
    ),
  sources: z
    .string()
    .optional()
    .describe(
      'Which sources to connect, comma-separated: slack, slack-export, github, discourse, csv. Defaults to whatever credentials are already in the environment.',
    ),
};

export function setupPromptText(community?: string, sources?: string): string {
  const name = community === undefined || community === '' ? 'this community' : community;
  const wanted =
    sources === undefined || sources === ''
      ? 'whichever sources have credentials in the environment (GITHUB_TOKEN, SLACK_BOT_TOKEN) plus any Slack export ZIP the human can point at'
      : sources;
  return `Set up ocmgr for ${name}, connecting ${wanted}.

Read the resource \`ocmgr://docs/setup\` first and follow it. In outline:

1. Check the environment: DATABASE_URL must point at a Postgres 17 you can create tables in, and OCMGR_WORKSPACE will hold the workspace id once it exists. Run \`ocmgr migrate\`.
2. Create the workspace with \`ocmgr workspace create --name "${name}" --json\` and export the id it prints.
3. Read \`get_setup_status\` (or \`ocmgr setup status --json\`) between steps to see missing inputs, previous verification and the last import. For each source, run \`ocmgr connection setup <kind> --json\` first. It returns the inputs it needs and any human step as \`{human_url, what_to_say}\` — stop there, give the human the URL and the exact words, and wait for them. Do not try to click through a vendor's OAuth flow yourself.
4. Create each connection with \`ocmgr connection create --kind <kind> --config '<json>' --json\`, then call \`verify_connection\` with its id (or \`ocmgr connection verify <id> --json\`). For the Slack API connector, check \`details.emailScope\`: if it is false the install dropped users:read.email, the connector will read no addresses at all, and matching will have no deterministic tier. Say so rather than tuning anything.
5. Call \`run_backfill\` with the connection id and an optional page limit. It enqueues pages and returns a job id; check progress with \`get_setup_status\`. If it returns \`no_worker\`, run \`ocmgr ingest <connectionId> --wait --json\` at a terminal. \`ocmgr ingest --enqueue\` is the same asynchronous path.
6. \`ocmgr avatars hash --json\` (a blocking key depends on it), then \`ocmgr match --all --json\`, then \`ocmgr profiles rebuild --json\`.
7. Report what happened with \`ocmgr stats --json\`: identities per source, members, links by method, and the size of the review queue.
8. Show the human the top of the review queue (\`get_review_queue\`), explain one item using its \`actions\` text, and let them decide. Do not decide items on their behalf unless they ask you to.

API keys: \`list_api_keys\` and \`revoke_api_key\` require admin scope. \`create_api_key\` always refuses hosted MCP callers; ask the owner to use Settings → API keys or the terminal bootstrap. Local stdio permits these three tools with OCMGR_MCP_WRITE=1 under the operator’s DATABASE_URL. Never repeat a returned token in logs or a summary.

Rules while you work: every command takes \`--json\`; mutating commands take \`--dry-run\` and you should use it when you are unsure. Errors come back as \`{code, message, hint}\` — read the hint, it names the fix. Never invent an email address or a member: everything you report should be something a command returned.`;
}
