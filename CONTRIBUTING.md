# Contributing

Thanks for looking. Keep it short and we will too.

- **Bugs, connector requests, provider requests**: use the issue templates.
- **Mappings** (`packages/connectors/catalogue/*.yaml`) are the easiest contribution: include a sample payload and the expected fragments/activities; the test runner does the rest.
- **Native connectors and enrichment adapters** implement the contracts in `packages/core`. Open an issue first so we agree on scope.
- **Licence**: contributions are accepted under Apache-2.0 with a Developer Certificate of Origin sign-off (`git commit -s`). No CLA.
- **Support** is async only: GitHub issues and email.
- Read `AGENTS.md` (it applies to humans too).

## Where to help

These areas need the most help:

1. **Connectors.** Add new sources and destinations, for example Zendesk, Intercom, GitLab, or more warehouses such as Redshift and ClickHouse. Start with a catalogue mapping if a reviewed piece exists. You can also test an existing source: the [Sources page](https://ocmgr.com/docs/sources) shows which sources are not tested yet. Most of them are platforms without a public trial, so a community that already uses one can help most. Keep credentials and member data out of issues.
2. **Self-hosting.** We test fresh deploys on Fly.io, Render and DigitalOcean. Try other hosts, report rough edges, and improve the [self-hosting guides](https://ocmgr.com/docs/self-hosting/install).
3. **Identity matching.** Add test cases and heuristics for merges and splits from messy real-world data. Run `pnpm test:matcher` before and after your change. Never include real people's data in a fixture.
4. **Docs and examples.** Write agent and MCP recipes, report and routing-rule templates, and translations. For a fix to a page on [ocmgr.com/docs](https://ocmgr.com/docs), open an issue that names the page and the change.
5. **Good first issues.** Look for the [`good first issue`](https://github.com/OCMGR/ocmgr/labels/good%20first%20issue) label: flaky tests, small UI polish and low-severity fixes.

Open an issue before you change the core pipeline (ingest, matching, queues), performance-sensitive paths, tenancy and row-level security, or authentication. We will agree on the approach with you first. Report security problems through [private vulnerability reporting](https://github.com/OCMGR/ocmgr/security/advisories/new), not in a public issue.

See the [development and testing guides](docs/README.md) for commands and contribution checklists.
