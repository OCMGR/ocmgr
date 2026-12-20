# Contributing to Datum

For installation and product guides, start at [Datum documentation](https://ocmgr.com/docs).
For changes to the code, read [CONTRIBUTING.md](../CONTRIBUTING.md) and
[the repository rules](../AGENTS.md).

For Outbox work, see [provider evidence and source coverage](outbox-provider-evidence.md)
and [testing Datum-triggered workflows](workflow-providers.md).

For post-delivery reports, see the [Hermes and OpenClaw plugins](../plugins/README.md).

## Run the checks

Use the Node and pnpm versions specified by the repository. Start Docker for
the database tests. From the repository root, run

```sh
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm test
```

For a quick check without Docker, run `pnpm exec vitest run --project '* (unit)'`.
Run `pnpm test:matcher` after changing identity matching. For a pull request,
run `pnpm ci:local` on the committed changes. For plugin changes, follow the
[live host setup](../plugins/README.md#run-the-live-outbox-regression-suite)
on each CI machine. Run both suites separately with `pnpm ci:local live`.

## Work on a specific area

- [Add a connector and check dependency locks](connectors.md)
- [Add a tenant table or generate a migration](tenant-table-checklist.md)
- [Test the CLI and regenerate its command tree](cli-testing.md)
- [Run the MCP smoke tests](mcp-smoke.md)
- [Check which write paths announce events](event-write-paths.md)
- [Test and benchmark post-commit job notifications](job-notifications.md)
- [Test the Zapier integration](zapier.md)
- [Complete the outbound publications migration](deviations/outbound-publications.md)

For database performance work, the [health queries](performance/sql/database-health.sql)
and [statement queries](performance/sql/top-statements.sql) are tested on PostgreSQL 17.
Use a disposable database for `scripts/perf/events-publish-count.mjs` and
`scripts/perf/drain-claim-explain.mjs`. Run each script with `--help` for its inputs.

## Update documentation alongside code

Run `pnpm exec tsx scripts/generate-docs-reference.ts` after changing tools,
public guide links or the Snowflake example. Commit both files in `docs/reference/`.
They are the inputs to the website's reference and link checks.

The three Markdown files in `packages/mcp/resources/` ship with the app so
agents can use them offline. The files under `test/fixtures/site/` provide
examples for tests, including restore scripts and the API contracts. The
website exports both sets. If a change affects a contract, include the updated
example with the change and describe the guide update in the pull request.
Maintainers reconcile the website and regenerate the exports before merging.
The short hosted prompts in `packages/mcp/resources/hosted-mcp/` are specific
to hosted sessions.
