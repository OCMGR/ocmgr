# CLI startup measurements

Baseline: `19e5e31a1a60a785b2d7d0ed164278efcc23dc87`, Apple M2,
macOS 14.1.1, Node v22.14.0, pnpm 11.7.0, Docker Desktop engine 29.7.2.
Measured on 2026-09-15 with the CLI and its dependencies built using
`pnpm -r --filter '@ocmgr/cli...' build`. No compile cache. Hyperfine was
unavailable, so each help command ran 20 times with `/usr/bin/time -p`;
the timer reports to 10 ms resolution. Module rows are the median of five
fresh Node processes, timing `await import()` with `performance.now()`.
They include each module's transitive graph and are **not additive**.

| Measurement | Before median (ms) | After median (ms) |
| --- | ---: | ---: |
| `--help` | 1205.0 | 30.0 |
| `members search --help` | 1205.0 | 30.0 |
| `program` | 1181.0 | 11.8 |
| `commands/serve` | 1164.5 | 1148.9 |
| `commands/members` | 658.6 | 659.3 |
| `commands/doctor` | 1176.1 | 1191.6 |
| `worker` | 1171.1 | 654.5 |
| `context` | 659.8 | 670.0 |
| `errors` | 643.2 | 646.0 |

| Full suite (`OCMGR_REQUIRE_DOCKER=1 pnpm test`) | Before | After |
| --- | ---: | ---: |
| `/usr/bin/time -p` real seconds | 373.71 | 303.34 |

The two help commands are `node packages/cli/dist/bin.js --help` and
`node packages/cli/dist/bin.js members search --help`. Each module timing
uses `node --input-type=module -e 'const start = performance.now(); await
import("./packages/cli/dist/program.js"); console.log(performance.now() - start)'`,
substituting the module path for the other rows. Run measurements serially,
outside the test suite, to avoid measuring contention from the test workers.

For each help command, collect the 20 `real` values, in seconds, with:

```sh
for run in {1..20}; do
  /usr/bin/time -p node packages/cli/dist/bin.js --help >/dev/null
done
for run in {1..20}; do
  /usr/bin/time -p node packages/cli/dist/bin.js members search --help >/dev/null
done
```

The server and doctor import costs remain: those dependencies load when their
commands run. Shared worker imports dropped from 1,171.1 ms to 654.5 ms; ordinary
read actions still load their engine and database dependencies.

`fixtures/baseline.json` SHA-256 before changes:
`c46f7e20ed326d037bab83dd0846dc91c30c9d25660af3fcdb4b8ac696feb225`.

Baseline suite: 354 files passed, 5 skipped; 4,367 tests passed, 13 skipped.
After suite: 356 files passed, 5 skipped; 4,373 tests passed, 13 skipped.
All 10 database suites ran in both; none skipped. These are one full run each,
including the shared global CLI build. The build marker was cleared before the
after run to include that cost again. The observed wall-clock saving is 70.37 s
(18.8%); help startup is about 40 times faster at this timer's resolution.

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
