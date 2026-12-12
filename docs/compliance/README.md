# Compliance evidence

This directory describes current mechanisms and owner work; it claims no SOC 2
report or ISO certification. Start with [controls](controls.md),
[credentials](credentials.md), and [data retention](data-retention.md).

Policy skeletons are marked **policy (owner)** until the owner writes the
TODO(owner) sentences, approves them and records operation. Links to code show
capability; an audit also needs evidence that the control operated during its
review period. The matrix is a scoped crosswalk, not the entire TSC or ISO
Statement of Applicability. Applicability and residual risk require owner review.

The inventories are partly generated: repository tests enumerate actual Drizzle
tables and doctor/connector fields and compare them to reviewed Markdown rows.
They validate every local evidence link, ADR reference and named mechanism.
Update the row in the same PR that adds or renames the underlying store or field.
Run `pnpm vitest run --project '@ocmgr/repo'` to check them.

CI runs on a workstation, not GitHub Actions (ADR 0055). `pnpm ci:local
evidence`, which the release train runs every 28 days, writes the synthetic
`restore-test-result.json`, the image SBOM (`image-sbom.cdx.json`, when `syft`
is installed) and a summary to a dated folder under `$OCMGR_EVIDENCE_DIR`
(default `~/.ocmgr/evidence`) on that workstation, and posts a
`local / evidence` status on the commit. Nothing uploads them: keeping them
(for example in the backup bucket) is the owner's responsibility. The database
bounded-work run (`pnpm ci:local performance`) keeps no artifact: its evidence
is the run's own pass or failure. Do not put real dumps, log payloads, personal
data or credentials in this directory or any evidence.

Doctor currently has no secret metadata: all EnvSchema fields need inventory
coverage unless explicitly exempted as public configuration in the test.
The redaction inventory describes the existing delivery-field redactor, not an
unimplemented universal logger. See ADR 0033.

An instance TypeSafe key enables judgment and tone unless the workspace opts out. Tone sends transient message text to this hosted sub-processor; OCMGR retains only event labels and keyed hashes. See [tone.md](../tone.md) and ADR 0038.

CI test selection is inventoried in [ci-shards.json](../../scripts/ci-shards.json):
unit/repo/web, engine integration with the REST API, and the remaining database
projects run one after another under [ci-local.mjs](../../scripts/ci-local.mjs). Each database shard owns
one Postgres 17 through the existing refcounted setup, and the runner caps
Vitest at two workers. [Project resolution](../../test/project-resolution.test.ts)
proves every Vitest project belongs to exactly one shard; a release requires a
green `local / …` status for every shard ([CI gate checks](../../test/ci-gates.test.ts),
and the hosted deploy script in the private operations repository). A pull request runs the
projects [ci-changed.mjs](../../scripts/ci-changed.mjs) selects. Reproduce a shard with
`OCMGR_REQUIRE_DOCKER=1 OCMGR_REQUIRE_BACKUP_TOOLS=1 node scripts/ci-shards.mjs <shard>`;
the runner prints its exact Vitest arguments and elapsed seconds.

Local selection proof, 2026-10-02, Docker Desktop / Postgres 17 (exact runner
commands above, two workers; each shard run separately):

| Shard | Elapsed seconds | Files passed / skipped | Tests passed / skipped | Database setups ran / skipped |
|---|---:|---:|---:|---:|
| `unit` | 252.4 | 267 / 2 | 3,387 / 8 | not required |
| `engine` | 556.2 | 186 / 10 | 1,557 / 25 | 1 / 0 |
| `database` | 760.0 | 201 / 3 | 1,928 / 6 | 9 / 0 |

These measure the exact Vitest selection, including its setup, not GitHub
runner wall time or the workflow's separate install/build steps. A preflight
typecheck overlapped part of the engine run. The first unrestricted-worker
database attempt exhausted local capacity and was cancelled; the runner now
caps concurrency. The first capped database run caught an extra role-setup
round trip; the helper was corrected without relaxing its query-budget test,
and the successful rerun is recorded above. No Actions run was invoked to
produce this evidence.

GitHub runner timings, run-20261003-101328 (ubuntu-latest, 2 vCPU, two Vitest
workers; read with `gh run view 37115698463 --json jobs`), before `@ocmgr/api`
moved from `database` to `engine`:

| Shard | Shard step seconds | Whole job seconds | Files passed / skipped | Tests passed / skipped | `timeout-minutes` now |
|---|---:|---:|---:|---:|---:|
| `unit` | 435 | 595 | 270 / 2 | 3,395 / 8 | 45 |
| `engine` | 795 | 987 | 193 / 10 | 1,571 / 26 | 90 |
| `database` | 1,803 | 1,993 | 205 / 3 | 1,940 / 6 | 120 |

The whole job adds checkout, install, `pnpm build` (116–155 s) and the
pg_dump/age install. In `database`, `@ocmgr/cli` was 1,987 of 2,586 file-seconds
and `@ocmgr/api` the next largest at 278, so `@ocmgr/api` moved to `engine`
(CF-yonheffx): about 1,600 s of `database` against 1,000 s of `engine` by the
same file times, rather than 1,800 against 800. Each timeout is about twice the
job it bounds (`TIMEOUT_MINUTES` in [ci-shards.mjs](../../scripts/ci-shards.mjs),
which `--matrix` hands to the job as `matrix.timeout`). No timing-sensitive
database suite failed under two workers in that run. On 2026-11-13 run
43337156014 was cancelled at the old bounds (engine 40, database 60 minutes)
with every test so far passing, so the two were raised to 90 and 120, and
unit, cancelled at 25 minutes on the next run, to 45; the measurements above
predate that growth.

Local rerun with the new split, 2026-10-03/04, Docker Desktop / Postgres 17, two
workers, on a laptop shared with a second full test run (so slower than the
table above, and not a runner measurement):

| Shard | Elapsed seconds | Files passed / failed / skipped | Tests passed / failed / skipped |
|---|---:|---:|---:|
| `unit` | 395.7 | 270 / 0 / 2 | 3,404 / 0 / 8 |
| `engine` (with `@ocmgr/api`) | 2,382.9 | 260 / 0 / 11 | 2,247 / 0 / 28 |
| `database` (without it) | 1,593.4 | 138 / 1 / 2 | 1,270 / 1 / 4 |

The one `database` failure was the new pg concurrency guard catching
`usage.test.ts` (CF-ayhbqcid), fixed and rerun on its own (12 / 12).
