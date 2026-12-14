# Contributing

Thanks for taking a look. We'd love your help.

- **Bugs, connector requests, provider requests**: use the issue templates.
- **Mappings** (`packages/connectors/catalogue/*.yaml`) are the easiest contribution: include a sample payload and the expected fragments/activities; the test runner does the rest.
- **Native connectors and enrichment adapters** implement the contracts in `packages/core`. Open an issue first so we agree on scope.
- **Licence**: contributions are accepted under Apache-2.0 with a Developer Certificate of Origin sign-off (`git commit -s`). No CLA.
- **Support** is async only: GitHub issues and email.
- Read `AGENTS.md` (it applies to humans too).

## Where to help

We'd love a hand with any of these:

1. **Connectors.** New sources and destinations are always welcome: think Zendesk, Intercom, GitLab, or more warehouses like Redshift and ClickHouse. If a reviewed piece already exists, a catalogue mapping is the quickest way in. Testing an existing source helps just as much. The [Sources page](https://ocmgr.com/docs/sources) shows which ones we haven't tested yet. Most are platforms without a public trial, so if your community already uses one, you're exactly who we need. Just keep credentials and member data out of issues.
2. **Self-hosting.** We run Datum on Fly.io, and the repository includes a Render Blueprint and an installer for DigitalOcean droplets. Wherever you run Datum, tell us how it went, rough edges included, and help us improve the [self-hosting guides](https://ocmgr.com/docs/self-hosting/install).
3. **Identity matching.** Real-world data is messy. Test cases and heuristics for tricky merges and splits make matching better for everyone. Run `pnpm test:matcher` before and after your change, and please don't put real people's data in a fixture.
4. **Docs and examples.** Agent and MCP recipes, report and routing-rule templates, and translations all help. Spotted something wrong on [ocmgr.com/docs](https://ocmgr.com/docs)? Open an issue with the page and what should change.
5. **Good first issues.** Have a look at the [`good first issue`](https://github.com/OCMGR/ocmgr/labels/good%20first%20issue) label: flaky tests, small UI polish and low-severity fixes.

Thinking about a change to the core pipeline (ingest, matching, queues), a performance-sensitive path, tenancy and row-level security, or authentication? Open an issue first so we can agree on the approach together. It saves you from a rewrite later.

Found a security problem? Please report it privately, as [SECURITY.md](SECURITY.md) describes, rather than in a public issue.

See the [development and testing guides](docs/README.md) for commands and contribution checklists.
