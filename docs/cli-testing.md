# CLI development and regression tests

## Registration and regression checks

`program.ts` builds the entire Commander tree from `command-tree.json`.
The original registrars remain the source of truth for names, descriptions,
arguments, flags, defaults, hooks and actions. `registrations.ts` holds inert
`import()` loaders; an action selects one registrar, then Commander parses the
same invocation against that registrar and runs its original hooks and handler.
The repeatable credential parser is shared between the two trees.

This keeps existing command implementations intact and avoids private Commander
handler fields. The tradeoff is checked-in, generated metadata. After changing a
command declaration, run:

```sh
pnpm exec tsx scripts/generate-cli-commands.ts
pnpm exec biome format --write packages/cli/src/command-tree.json
```

The consistency test compares every command, argument, option, default and
registrar assignment, then every help page, against the original registrations.
It refuses unsupported argument/option parsers instead of silently dropping them.
The existing parity test still walks the full tree synchronously without running
any handler. A focused adapter test pins lazy selection, original pre-action
hooks, global flags and repeated parsing with both Node and user argv forms.

`test/cli-startup.test.ts` spawns the **compiled** binary with an ESM load listener
and a CommonJS require hook. Both `--help` and `members search --help` must avoid
`@ocmgr/api`, `@ocmgr/auth`, `better-auth`, `@polar-sh/sdk`,
`@modelcontextprotocol/sdk` and `@hookdeck/outpost-sdk`, as well as the engine,
database, MCP, events, pieces host and command implementations. A read-action
check also proves the members handler runs without loading the HTTP/auth graph.

The startup budget is **600 ms median of five fresh processes** for `--help`,
with instrumentation and compile caching disabled. This is a generous regression
ceiling under runner contention, not a target or a benchmark result. The test
uses the shared `buildCli()` helper, so it does not race other suites' builds.


## Gates for a change here

What a change to the lazy registration or the startup budget has to pass. This
is the list, not a record of one run: a recorded pass is true of the commit that
recorded it and of nothing after it, and the tables above are dated against a
named baseline for exactly that reason.

```sh
pnpm lint && pnpm typecheck
OCMGR_REQUIRE_DOCKER=1 pnpm test
pnpm test:matcher
pnpm exec tsx scripts/generate-cli-commands.ts && git status --porcelain
docker build -t ocmgr:cli-entry .
docker run --rm ocmgr:cli-entry --help
docker run --rm ocmgr:cli-entry doctor --help
```

The generator line has to leave the tree clean: checked-in metadata that no
longer matches the registrars is the one failure this design can have, and
`packages/cli/test/command-tree.test.ts` is what turns it into a test failure
rather than a wrong help page.

The two `docker run` lines are the ones easiest to skip and the ones that
matter. `ocmgr` is the image's entrypoint, so a registration that resolves only
from a source checkout turns `--help` into a stack trace on a stranger's first
command. Both outputs should be identical to the same commands run against the
built binary. Run the pieces host's own checks in the image too; the pins
themselves live in `packages/connectors/catalogue/`, not on this page.

## Telemetry SDK import boundary

ADR 0052 step 2 adds a dependency-free recording facade. `startTelemetry`
returns an already resolved no-op handle when both export switches are absent;
only enabled `serve`/`worker` import `telemetry/dist/sdk.js`. The compiled
module-graph regression test excludes the SDK, runtime sampler, metrics SDK,
Prometheus/OTLP exporters and resources from help and one-shot member searches,
including a search with both telemetry export variables set. Doctor's explicit
reachability probe does not start the SDK. No startup baseline is re-measured
or claimed by this change.

Step 3 extends the same gate to the trace SDK, async-hooks context manager and
trace exporter. Manual spans require no Node loader hooks; the facade has no
OpenTelemetry imports. The overhead benchmark is separate from the CLI budget.
