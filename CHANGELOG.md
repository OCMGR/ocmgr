# Changelog

Every notable change to Datum, newest first. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Until 1.0.0, a
minor version (0.x.0) can contain breaking changes, and a patch version (0.x.y)
does not.

A breaking change is one that needs you to act when you upgrade: a REST route,
an MCP tool or a CLI command or flag that is removed, renamed or answers in a
different shape, an `OCMGR_*` environment variable that is removed or renamed,
or a migration that needs a step from you. Each release lists its breaking
changes first, with what to do.

Each release is a `v<version>` tag and a
[GitHub Release](https://github.com/OCMGR/ocmgr/releases). To install a
version, check out its tag (`deploy/droplet/install.sh --ref v<version>`).

This file is written by `pnpm release:prepare` from the labels and
descriptions of the merged pull requests. See "Releases and the changelog" in
`AGENTS.md`.

## [0.2.0] - 2026-12-15

### Breaking changes

- **Overwrite earlier S3 exports when erasing personal data** ([#33](https://github.com/OCMGR/ocmgr/pull/33))

  After an S3 sink may have written an object, you cannot change the bucket or prefix of its connection. The update returns a conflict. This also applies to archived sinks and to deliveries that may have lost their acknowledgement. To export to a new location, create a new connection and sink. Keep the original connection, so that current and future erasures can reach the objects it wrote. You can still rotate credentials. You can still change the bucket or prefix before the first possible write.

  Erasure now overwrites earlier objects under their original keys, so an earlier key can contain scrubbed records. Readers that apply the latest delivery sequence need no change. If your bucket policy allows only new keys, allow overwrites on the export prefix before you upgrade. Datum needs no new read, list or delete permission.

### Added

- Deliver held events to a re-enabled destination about twelve times faster ([#21](https://github.com/OCMGR/ocmgr/pull/21))
- Connect Google Sheets destinations through Datum's own Google app on hosted instances ([#31](https://github.com/OCMGR/ocmgr/pull/31))
- Show own OAuth app setup as numbered steps with this server's exact values ([#36](https://github.com/OCMGR/ocmgr/pull/36))
- Clarify Settings confirmations for disconnecting, disabling and archiving ([#35](https://github.com/OCMGR/ocmgr/pull/35))

### Changed

- Make one key-column read per Google Sheets delivery ([#30](https://github.com/OCMGR/ocmgr/pull/30))

### Fixed

- Show the Intake log for Slack exports uploaded in the browser ([#17](https://github.com/OCMGR/ocmgr/pull/17))
- Fix Docker builds when ZIP extraction restricts access to the PostgreSQL signing key ([#15](https://github.com/OCMGR/ocmgr/pull/15))
- Start the API and both workers reliably on Render ([#16](https://github.com/OCMGR/ocmgr/pull/16))
- Keep Outpost delivery logs when Postgres restarts or fails over ([#18](https://github.com/OCMGR/ocmgr/pull/18))
- Fix Home's quarter view timing out on busy communities ([#23](https://github.com/OCMGR/ocmgr/pull/23))
- Fix two-factor, passkey and sign-out failing with "Invalid origin" ([#22](https://github.com/OCMGR/ocmgr/pull/22))
- Fix launch QA findings in segments, review undo, first contributions, self-host imports and web screens ([#20](https://github.com/OCMGR/ocmgr/pull/20))
- Share backfill slots fairly, report failed base backups and answer lost database sessions with 503 ([#24](https://github.com/OCMGR/ocmgr/pull/24))
- Preserve existing first and last names when syncing Salesforce Contacts ([#27](https://github.com/OCMGR/ocmgr/pull/27))
- Protect Google Sheets rows during sync and show saved audiences for activity sinks ([#29](https://github.com/OCMGR/ocmgr/pull/29))
- Preserve HubSpot emails on merged contact updates and clear stale delivery warnings ([#28](https://github.com/OCMGR/ocmgr/pull/28))
- **Breaking:** Overwrite earlier S3 exports when erasing personal data ([#33](https://github.com/OCMGR/ocmgr/pull/33))
- Keep analytics erasure requests visible after newer deliveries ([#34](https://github.com/OCMGR/ocmgr/pull/34))
- Keep customer credentials separate when connecting with Datum’s app ([#37](https://github.com/OCMGR/ocmgr/pull/37))

### Security

- Stop workspace viewers listing other users through an empty or uppercase workspace id ([#19](https://github.com/OCMGR/ocmgr/pull/19))

## [0.1.2] - 2026-12-13

### Added

- Track PostgreSQL archive failures and estimate WAL replay time from the latest completed Barman backup. The estimate excludes download and startup time. ([#3](https://github.com/OCMGR/ocmgr/pull/3))
- Give the live demo form and confirmation the same layout as the Datum sign-in page. ([#8](https://github.com/OCMGR/ocmgr/pull/8))

### Fixed

- Retry temporary database cleanup after a brief connection outage and explain when a PostgreSQL version mismatch may have caused a restore to fail. ([#13](https://github.com/OCMGR/ocmgr/pull/13))
- Apply the same last-seen cutoff to Members, CSV exports and saved segments. Refresh the source page when a CSV import finishes. ([#12](https://github.com/OCMGR/ocmgr/pull/12))

### Security

- Restrict which content the browser can load, limit session cookies to the sign-in host and separate cached data by account, workspace and role. ([#9](https://github.com/OCMGR/ocmgr/pull/9))
- Block page embedding and unsafe redirects, and keep internal error details out of browser messages. ([#10](https://github.com/OCMGR/ocmgr/pull/10))
- Check workspace ownership before changing members or invitations and validate external links. New browser sessions expire after 30 days, even with regular use. ([#11](https://github.com/OCMGR/ocmgr/pull/11))

## [0.1.1] - 2026-12-12

### Fixed

- Resume sink sweeps where they stopped inside a large commit ([#1](https://github.com/OCMGR/ocmgr/pull/1))

## [0.1.0] - 2026-12-12

The first versioned release.

[0.2.0]: https://github.com/OCMGR/ocmgr/compare/v0.1.2...v0.2.0
[0.1.2]: https://github.com/OCMGR/ocmgr/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/OCMGR/ocmgr/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/OCMGR/ocmgr/releases/tag/v0.1.0
