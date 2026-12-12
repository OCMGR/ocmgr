# Datum plugin for Claude Code

Seven skills, each a sequence of commands with a check after every one. ADR 0019:
docs are tests, so nothing here is prose that could quietly stop being true —
if a step's check fails, the skill says so and stops rather than continuing.

| Skill | What it does |
|---|---|
| `deploy-droplet` | Installs on a fresh Ubuntu 24.04 VPS over SSH, verifying each step from your machine. |
| `deploy-local` | Brings the compose stack up on the machine you are on. |
| `connect-sources` | GitHub token, Slack app, or a CSV export — each ending in `connection verify`. |
| `operate` | `doctor`, proving the scheduled backups restore, restoring, upgrades, the optional `events` profile, and reading `/healthz` when something is wrong. |
| `connect-sinks` | The other direction: a sink into HubSpot, Salesforce, Snowflake, Postgres or S3 — verify, test one person, switch on, backfill. |
| `map-source` | Drafts a catalogue mapping from a sample payload, with round-trip samples — how a source with no connector becomes one, in a checkout. |
| `community-metrics` | Defines nine community metrics with guarded SQL recipes, saved reports and themed chart exports. |

Install it:

```sh
claude plugin install ocmgr@https://github.com/OCMGR/ocmgr --path deploy/claude-plugin
```

or point Claude Code at a checkout: the plugin is `deploy/claude-plugin/` in
this repository.

Then say what you want: *"install Datum on my droplet at 203.0.113.10"*,
*"connect our GitHub org"*, *"is this instance backed up?"*, *"put our champions
in HubSpot"*, *"read this export we have no mapping for"*.
