---
name: map-source
description: Draft a catalogue mapping from a sample payload — a JSON push or webhook body, a CSV header row, or an Activepieces action response — validate it against the mapping schema, and prove it with round-trip samples. Use when the user wants Datum to read a source it has no mapping for, asks to add a connector kind, a piece, or an import format, or has a payload and wants to know what Datum would make of it.
---

# Draft a catalogue mapping

A mapping is **data**: one YAML file saying which incoming field becomes which
observation field, what the external id is, and what the source is allowed to
call `verified`. Adding one is how a Datum install learns to read a new source,
and it needs no new code (ADR 0020).

Two rules bound everything below, and neither is negotiable:

- **The surface is gated by the repository, not by what is installed.** A piece
  kind exists once its mapping is merged here — never because a package was
  installed (ADR 0028). Do not run `npm install`, `ocmgr pieces install` or
  anything else against an unreviewed package to "see what it returns"; work
  from a payload the user already has.
- **A mapping without samples does not load.** The loader refuses it, so the
  round-trip samples are part of drafting, not a later chore.

You need a checkout of this repository and a recorded payload. Everything here
runs in the checkout; nothing touches a running instance until the last section.

## 1. Read the schema, and build the loader you will check against

```sh
sed -n '1,120p' packages/connectors/catalogue/src/schema.ts
pnpm -r --filter '@ocmgr/connector-catalogue...' build
```

**Check**: the build exits 0. `schema.ts` is the whole vocabulary — the closed
`Transform` list, `ColumnMapping`, `StreamMapping`, `ExternalIdRule`,
`MappingSample`, and `PieceHeader` for a piece. Do not invent a key: the schema
is strict, and a misspelled one is refused at load rather than ignored.

## 2. Get the payload, from where the source already put it

```sh
# A JSON push or webhook this instance has already received:
ocmgr inbound list --connection <connectionId> --json
ocmgr inbound show <inboundId> --json
# A CSV export: its header row, and one row that is not all empty.
head -2 /path/to/export.csv
```

**Check**: you are holding one real record, not a vendor doc's example. Write
the shape down before mapping it — a payload that turns out to be an array of
envelopes rather than an array of people is the mistake this step exists for.

Ask the user for a payload if there is none recorded. Never fabricate one: the
samples become the mapping's test, and a test over an invented body proves the
mapping matches your guess.

## 3. Draft the file

`packages/connectors/catalogue/<id>.yaml`, or `pieces/<id>.yaml` for a piece.
**The file name is the id** — the loader refuses a mapping that answers to a
different name than it is called.

```yaml
id: acme-export
format: json                # `csv` for a file of rows
version: 1
title: Acme community export
provenance: https://docs.acme.example/api/members
source_kind: generic        # what fixes survivorship rank and matching policy
streams:
  users:
    records: /data/members  # RFC 6901 pointer to the array, or "" for one record
    external_id: { from: [id], fallback: drop }
    unknown_columns: custom # `custom` reports what no alias claimed
    columns:
      id: { aliases: [id], skip: true }
      email: { aliases: [email, primary_email], field: email, transform: email }
      name: { aliases: [name, full_name], field: name, transform: text }
      handle: { aliases: [handle, username], field: handle, transform: handle }
samples:
  - name: one member
    stream: users
    json: { id: 42, email: "ada@acme.test", name: "Ada Lovelace" }
    expect:
      externalId: id:42
      fragments:
        - { field: email, value: "ada@acme.test", verified: false }
        - { field: name, value: "Ada Lovelace" }
```

Four decisions worth making deliberately, because each one is wrong by default
in a different direction:

- **`verified`.** It means the source *proved* the value, not that it looks
  well-formed. ADR 0008: a file somebody hands us proves nothing, so every
  column of every export mapping is `verified: false`. Claiming otherwise is
  what lets a bad row auto-merge two people.
- **`external_id`.** `fallback: drop` refuses a record with no candidate;
  `row_hash` keeps it as an identity a human can see and delete. Prefer `drop`
  for a webhook, `row_hash` for a bulk export where losing a row is worse.
- **A column takes exactly one of `field`, `custom_key` or `skip: true`.** Use
  `skip: true` for a value another rule already carries — the id — so it stays
  documented and out of the unknown-column report.
- **Activity streams store titles and refs, never message text** (ADR 0007).
  There is no field for a body; do not add one.

## 4. Write the round-trip samples

One sample per stream, minimum: the record in, and every fragment or activity it
must produce. `absentFields` is how you pin a field the mapping must *not*
emit — the assertion that catches the next person widening a transform.

```sh
cd packages/connectors/catalogue && node --input-type=module -e '
import { loadMappingFile, runSamples } from "./dist/index.js";
const m = loadMappingFile(process.argv[1]);
console.log(JSON.stringify({ id: m.id, streams: Object.keys(m.streams), samples: m.samples.length, failures: runSamples(m) }, null, 2));
' <id>.yaml
```

**Check**: `failures` is `[]` and `samples` is at least the number of streams. A
failure names the sample and what it expected; a load error names the path
(`streams.users.columns.email.transform`) and the value it refused.

## 5. Run the catalogue's own gate

```sh
pnpm --filter '@ocmgr/connector-catalogue' test
pnpm exec biome check packages/connectors/catalogue
```

**Check**: both exit 0. The catalogue test walks every shipped mapping, runs
every sample, and checks internal consistency — a stream naming a column that
does not exist, an activity stream with no `actor_from`. Adding the YAML added
its tests; there is no `.test.ts` to write.

## 6. A piece mapping, additionally

A piece mapping is the same file with a `piece:` header, and it is the only
thing that makes `piece:<id>` a connector kind. Pin it exactly:

```sh
npm view '@activepieces/piece-<name>@<version>' dist.integrity
pnpm --filter '@ocmgr/pieces-host' test
```

**Check**: the printed `sha512-…` is what the mapping's `integrity` says, and
the host's tests pass. Then, in the header:

- `auth_type` plus **`auth_props` for `CUSTOM_AUTH`**: name the credentials the
  piece's auth needs, one at a time (`{ credential: apiKey }`), and write every
  other prop as a literal (`{ value: "https://{region}.example.com" }`) with
  `{prop}` filled from the connection's config. The vault record also holds the
  inbound gateway's own secret and any OAuth client secret; a piece gets what
  the mapping names and nothing else. The schema requires this of a
  `CUSTOM_AUTH` mapping and refuses it from any other.
- `backfill` recipes select records with a pointer and page with
  `page.cursor_from`/`cursor_prop`. `mode: url-query` follows only the query
  state of a vendor's `next` link and **requires `page.origin`** — the one
  https origin that link may name, `{prop}` substitution included.
- Read the package before you write a recipe: `npm pack` it into a scratch
  directory outside the repository and read its source for the trigger, action
  and auth you mean to name. A trigger or action that is not in the pinned
  bundle — and no `custom_api_call` to reach the vendor instead — means the
  mapping is not written.
- A list of parents with a child page each (webinars and their registrants, a
  channel's videos and their comments) is a fan-out: `each` with an anchored
  `id_pattern`, a `carry` of the parent values a child may read as
  `/ocmgr_parent/<name>`, and `{ocmgr_parent}` in the child's props. A stream
  whose records are events goes in `piece.events`, and its activities carry
  `payload.thread_ref` (a `custom_key: thread_ref` column with a `prefix`).
  `value`, `map`, `select` and `{prop}` in a pointer cover a fixed value, a
  closed translation, one array element by a property, and a field the
  operator names in config. `zoom.yaml`, `calendly.yaml` and `typeform.yaml`
  are the worked examples.
- A vendor that can sign its webhooks must be made to. If the pinned trigger
  subscribes without a secret, write a `signed-webhook` trigger instead
  (`typeform.yaml`, `calendly.yaml`): the host subscribes through
  `custom_api_call` with `{ocmgr_signing_key}` in the body and the gateway
  checks the vendor's HMAC. A new scheme is host code and a review, not YAML.
- `licence_override` needs a reason of real length, linking the upstream
  licence. Only MIT, Apache-2.0, BSD-2/3 and ISC are accepted otherwise.
- Import nothing from Activepieces but `pieces-framework` and `piece-*`.

Do not install the package to try it. The mapping is reviewed in this
repository first; `ocmgr pieces install` then installs only a pin the catalogue
already names, and hosted installs refuse anything not in the image.

## 7. Exercise it against a running instance

Only once the checks above pass, and only for a `csv` or `generic` mapping — a
piece kind is not a kind until the mapping is merged and shipped.

```sh
ocmgr connection setup csv --json
ocmgr connection create --kind csv --config '{"path":"/path/to/export.csv","mapping":"<id>"}' --json
ocmgr connection verify <connectionId> --json
ocmgr ingest <connectionId> --dry-run --json
ocmgr members search --source csv --json
```

**Check**: `verify` returns `ok: true` and names your mapping and the stream it
chose per file; the dry run reports real counts and writes nothing. For a JSON
push, the same shape with `--kind generic --config '{"mapping":"<id>"}'`.

If `verify` reports no mapping claimed a file, the file's headers do not satisfy
the stream's `detect` block — widen `aliases`, or add a `requires_one_of` anchor
for the column no other file can have. Report what it said; do not loosen
`detect` until it matches by accident.

## Do not

- Install, download or execute an unreviewed package to inspect a source.
- Mark an export's columns `verified`, or add a transform that guesses.
- Put a secret in `config`; credentials go in the vault through `--secret`.
- Add a matcher weight, or touch `packages/core/src/score.ts`. A mapping decides
  what is observed; it never decides what merges.

## CSV header drift before writing another mapping

Replace `<workspaceId>` with the target workspace UUID. Stage the file in its import directory (`OCMGR_IMPORT_DIR/<workspaceId>`, `/data/imports/<workspaceId>` by
default; a backfill queued from the web UI, REST or MCP refuses a path outside
it), then preview the shipped catalogue:

```sh
ocmgr connection create --kind csv --config '{"path":"/data/imports/<workspaceId>/contacts.csv"}' --dry-run --json
```

**Check**: inspect `verification.details.files[].proposal`, including each
column's method and score, plus role-address and unusable-key counts. A fuzzy
proposal is inactive until the operator accepts it. After acceptance:

```sh
ocmgr connection create --kind csv --config '{"path":"/data/imports/<workspaceId>/contacts.csv","mapping":"auto"}' --json
ocmgr connection show CONNECTION_ID --json
ocmgr connection verify CONNECTION_ID --json
ocmgr ingest CONNECTION_ID --dry-run --json
```

**Check**: replace `CONNECTION_ID` with the returned ID; `config.columns` must
contain the accepted per-file plans. Verify must be `ok: true`. Review dry-run
quality counts before ingesting. Edit complete column plans through
`connection update --config`; a renamed header or changed file set needs a new
acceptance. The Import web screen provides a local editor and the same commands.
