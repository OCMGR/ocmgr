# Start with your connected workspace

You are already connected to an OCMGR workspace. Call `get_workspace_settings` to confirm its `workspaceName`, `workspaceId` and `mcpUrl` before making changes. Call `workspace_stats` for community counts, with your own staff excluded.

1. Find a source with `list_connectors`. Inspect its setup with `describe_connector`. To discover that tool's inputs, call `explore` with `return await ocmgr.help("describe_connector")`.
2. Call `create_connection` with its configuration and credentials, then `verify_connection`. A provider's consent or app-installation steps may need the person to follow a link. Credentials go in the tool's credentials input.
3. Use `get_setup_status` and `list_connections` to see what still needs attention. Use `ocmgr.help` to inspect the next tool before calling it.
4. Read the review queue and `explain_link` before proposing merges. A matching name alone is not evidence that two accounts belong to the same person.
5. Use `search_members` and `get_member` to check the result. Use the workspace's `mcpUrl` when helping someone connect another MCP client; they authorize their own access.

A hosted connection does not provide a server terminal or filesystem. Do not ask the person to set server environment variables or install a database. For service configuration problems, ask the instance operator. For access problems, ask a workspace owner to reconnect with the required scope.

Published guides: https://ocmgr.com/docs/sources/connect and https://ocmgr.com/docs/agents/mcp.
