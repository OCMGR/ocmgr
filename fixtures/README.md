# @ocmgr/fixtures

Synthetic community generator with ground truth, and the matcher
precision/recall harness that gates `pnpm test:matcher` (build plan, Phase 0
task 2).

## Generator

```ts
import { generate } from '@ocmgr/fixtures';
const { identities, activity, csvRows, truth, stats } = generate({
  humans: 20000,
  seed: 7,
  noise: 'medium', // 'low' | 'medium' | 'high'
});
```

`generate()` invents `humans` people and observes each through the sources they
are present on (Slack 85%, Discourse 55%, GitHub 60%, CSV 40%), applying the
plan's noise: Zipf-weighted names with ≈5% sharing a full name, nicknames,
transliterated non-Latin names (3%), handle templates (first+last, f+last,
last+digits, 15% unrelated pseudonym) with per-source drift, corporate vs
freemail (55/45), GitHub public email 30%, noreply (10%) and different (5%)
commit emails, avatars (unique-across-sources 25%, shared logo 3% in groups of
5–50, default 20%) as 64-bit hashes with small Hamming perturbations, 2%
duplicate Slack accounts, display-name noise, cross-source joins within 14 days
(40%), log-normal 90-day activity, and CSV rows with 10% wrong emails, 5%
duplicate rows, 5% homonyms and 1% same-name-same-company traps. Explicit
cross-references occur at realistic rates (GitHub profile links a Twitter/blog
20%, Slack profile carries a GitHub URL 10%, Discourse `associated_accounts`
15%) so the deterministic tier has work to do.

Noise scales the noisy fractions (low ×0.5, high ×1.5); structural rates are
fixed. Everything is a pure function of `(humans, seed, noise)` — one seeded
PRNG, no `Math.random`, no clock. `truth` maps every identity id to its human.

CLI (the root `ocmgr fixture` command will wrap this):

```sh
pnpm --filter @ocmgr/fixtures generate --humans 20000 --seed 7 --noise medium --out fixtures/out/
pnpm --filter @ocmgr/fixtures harness  --humans 20000 --seed 7 --noise all
```

`generate` writes `identities.jsonl`, `activity.jsonl`, `csv.jsonl` and
`truth.jsonl`.

## Harness

`runHarness(fixture)` runs the in-memory equivalent of `match.full`: blocking
keys → key counts → candidate pairs (with 200 seeded negative assertions on true
pairs) → `scorePair` → deterministic and probabilistic auto-links applied in
confidence order under the cluster-size gate and member-level negative checks →
review items in queue order → an oracle that accepts an item iff both sides are
the same human. Membership comes from `components()` in core's cluster module;
an incremental union-find only gates link application and is cross-checked
against it.

The typed `HarnessReport` (and `formatReport()`) carries:

- **precision** — cluster-pairwise on auto-links: co-membered pairs sharing a
  human / all co-membered pairs, so a chained cluster is punished for every
  wrong pair it implies;
- **recall** — with the oracle (truth pairs co-membered / truth pairs) and
  auto-only, plus a loss breakdown by cause and by source pair;
- **csv** — auto-links touching a CSV row, and how many were not the
  deterministic verified-email rule (must be 0);
- **negatives** — the seeded assertions never appear as candidates, links or
  review items, and are never co-membered;
- **llr** — per signal variant, the empirical log-likelihood ratio from truth
  next to the configured weight;
- samples of wrong auto-links and of truth pairs that scored below the review
  floor, with their evidence.

`fixtures/test/matcher.test.ts` runs 20k humans at all three noise levels and
is wired into `pnpm test:matcher`.

## Fixture connector

`createFixtureConnector(name)` wraps the generator in the connector contract
(ADR 0005) so a fixture can be pushed through the *database* pipeline rather
than only the in-memory harness. `fixtureConnectors` holds one per **connection**
the generator invents — `fixture-slack`, `fixture-slack-2`, `fixture-discourse`,
`fixture-discourse-2`, `fixture-github`, `fixture-csv`; the CLI registers them,
and `ocmgr spike --fixture <humans>` creates the six connections with the
same `{humans, seed, noise}` config and drains them.

One per connection rather than one per source kind (CF-belkgvga): the second
Slack workspace and the second forum are the pairs ADR 0006's 2026-09-09
amendment is about, and a connector per kind stamped both workspaces with its
own `ctx.connectionId` — so the database pipeline scored them as one population
while the in-memory harness scored them as two. Carrying the generated
`connectionId` through the fragment instead is not available: a fragment's
connection is a foreign key, so the second connection has to exist.

Pages are slices of that connection's identities in generation order (config
`pageSize`, default 2000) with their activity; the cursor is `{offset}`. The
fixture is generated once per config per process (one-entry cache), so paging
is cheap. `fixtureTruthByExternalId(config)` returns the truth keyed
`source:externalId`, which is how `ocmgr spike` measures the database
graph's precision against the generator (`fixture.db_truth` in the summary).
