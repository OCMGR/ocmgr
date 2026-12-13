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

[0.1.2]: https://github.com/OCMGR/ocmgr/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/OCMGR/ocmgr/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/OCMGR/ocmgr/releases/tag/v0.1.0
