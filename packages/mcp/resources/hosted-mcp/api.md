# Use the hosted MCP connection

`get_workspace_settings` identifies your workspace and its MCP address. The initialization instructions identify the workspace and your granted scopes. Read access can inspect the graph. Write access can change it. Admin access additionally manages connections, routing, destinations, sinks and workspace settings, undoes pinned merges and permits confirmed erasure.

The compact tool list includes thirteen essential reads and permitted write/admin tools. Check `list_member_timeline` before contacting a member. Use `list_outcomes` for plans and results. Other reads remain callable by name. Use `explore` with `return await ocmgr.search("report")` to find reads, including direct-only reads. `return await ocmgr.help("run_report")` describes any tool's inputs and outputs. `callableInExplore` tells you whether `ocmgr.call` can execute it inside the sandbox; when false, call the named tool directly. Knowing a schema does not grant permission to call it.

Input names are case sensitive. Some person and connection selectors accept both camelCase and snake_case for compatibility; help lists those aliases. If both spellings are supplied they must agree. Use the documented spelling for other fields.

Errors give a code and, when available, a next step. `FORBIDDEN` requires different access, not repeated attempts. Ask an owner to reconnect the client with the needed scope. `CONFIG` may require an instance operator. This connection cannot change server environment variables or access local files.

Five `workflow_*` prompts describe event workflows; the sixth, `workflow_chart`, guides aggregate charts with `get_metric` and saved reports. `events/subscribe` is an MCP protocol method, not a tool. The callback must verify signed requests and answer the verification POST with a successful JSON response containing the same `challenge`. An ordinary request bin cannot complete this handshake.

For event actions, pass `data.event_id` as `event_id`. Use `idempotency_key` to distinguish separate workflows for the same event and tool. For `add_note`, a stable `requestId` is needed only when neither of those keys is present. Repeated completed calls return the original result with `replayed: true`; `input_differed` means the retry changed its inputs. `idempotency_replayed` is a compatibility alias for `replayed`.

Published guides: https://ocmgr.com/docs/agents/mcp and https://ocmgr.com/docs/agents/mcp-events.
