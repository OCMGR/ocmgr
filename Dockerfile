# The self-host image: one container that is the CLI, the REST API and every
# connector. `ocmgr` is the entrypoint, so `docker run … doctor --json`,
# `… migrate` and `… serve` are all the same image with different arguments.
#
# Two stages, and a small third. `builder` installs the whole workspace and
# compiles it; `runtime` takes the compiled tree with dev dependencies pruned
# away. The runtime also receives the two age binaries and their license.
#
# The base image is pinned by digest, in every stage and to the same digest. A
# floating `node:22-bookworm-slim` means the same commit builds a different
# image next week, which is the whole reason a self-hoster cannot reproduce a
# report; worse, two `FROM` lines can resolve to *different* images across a
# cache boundary, so the tree compiled against one libc ships on another. Bump
# it deliberately: `docker pull node:22-bookworm-slim && docker image inspect
# node:22-bookworm-slim --format '{{index .RepoDigests 0}}'`.

# ---------------------------------------------------------------------------
# builder
# ---------------------------------------------------------------------------
FROM node:22.23.5-bookworm-slim@sha256:e9f565d32859f0cbfb52125eafe8be39390f24dac302dc3cdf566e8ba3ab21ee AS builder

ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    CI=1
# `npm i -g pnpm@<version>`, not `corepack enable`: corepack resolves and
# downloads a pnpm from the registry at build time, outside the lockfile, and is
# being unbundled from the Node images. The version is `packageManager` in
# package.json and must be changed with it.
RUN npm install -g pnpm@11.7.0

WORKDIR /app

# Manifests first, so a source-only change reuses the install layer. Every
# workspace package is listed explicitly: pnpm needs the whole graph before it
# will resolve `workspace:*`.
#
# A missing line does NOT fail this build — `COPY packages ./packages` below
# brings the manifest in afterwards and `pnpm -r build` then works, so the only
# symptom is an install layer that was resolved against a different graph than
# the one that gets compiled. `apps/web` and `packages/connectors/discourse`
# were both added without a line and nothing noticed. The loud failure is
# `test/deploy-contract.test.ts`, which reads this block against
# pnpm-workspace.yaml.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches ./patches
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY fixtures/package.json fixtures/
COPY packages/auth/package.json packages/auth/
COPY packages/brand/package.json packages/brand/
COPY packages/cli/package.json packages/cli/
COPY packages/core/package.json packages/core/
COPY packages/chart-theme/package.json packages/chart-theme/
COPY packages/db/package.json packages/db/
COPY packages/egress/package.json packages/egress/
COPY packages/telemetry/package.json packages/telemetry/
COPY packages/engine/package.json packages/engine/
COPY packages/pieces/runner/package.json packages/pieces/runner/
COPY packages/pieces/host/package.json packages/pieces/host/
COPY packages/judgment/package.json packages/judgment/
COPY packages/enrichment/core/package.json packages/enrichment/core/
COPY packages/enrichment/pdl/package.json packages/enrichment/pdl/
COPY packages/enrichment/mcp/package.json packages/enrichment/mcp/
COPY packages/enrichment/apollo/package.json packages/enrichment/apollo/
COPY packages/vault/package.json packages/vault/
COPY packages/events/package.json packages/events/
COPY packages/jobs/package.json packages/jobs/
COPY packages/mcp/package.json packages/mcp/
COPY packages/connectors/catalogue/package.json packages/connectors/catalogue/
COPY packages/connectors/csv/package.json packages/connectors/csv/
COPY packages/connectors/discourse/package.json packages/connectors/discourse/
COPY packages/connectors/vanilla/package.json packages/connectors/vanilla/
COPY packages/connectors/bettermode/package.json packages/connectors/bettermode/
COPY packages/connectors/circle/package.json packages/connectors/circle/
COPY packages/connectors/flarum/package.json packages/connectors/flarum/
COPY packages/connectors/verint/package.json packages/connectors/verint/
COPY packages/connectors/bevy/package.json packages/connectors/bevy/
COPY packages/connectors/gainsight-cc/package.json packages/connectors/gainsight-cc/
COPY packages/connectors/gradual/package.json packages/connectors/gradual/
COPY packages/connectors/stackoverflow/package.json packages/connectors/stackoverflow/
COPY packages/connectors/dev/package.json packages/connectors/dev/
COPY packages/connectors/http/package.json packages/connectors/http/
COPY packages/connectors/generic/package.json packages/connectors/generic/
COPY packages/connectors/discord/package.json packages/connectors/discord/
COPY packages/connectors/meetup/package.json packages/connectors/meetup/
COPY packages/connectors/luma/package.json packages/connectors/luma/
COPY packages/connectors/tightknit/package.json packages/connectors/tightknit/
COPY packages/connectors/oauth/package.json packages/connectors/oauth/
COPY packages/connectors/github/package.json packages/connectors/github/
COPY packages/connectors/registry/package.json packages/connectors/registry/
COPY packages/connectors/slack/package.json packages/connectors/slack/

RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile

COPY tsconfig.base.json tsconfig.json ./
COPY apps ./apps
COPY deploy/discourse ./deploy/discourse
COPY deploy/n8n ./deploy/n8n
COPY fixtures ./fixtures
COPY packages ./packages
RUN ln -s packages/mcp/resources ./docs
COPY AGENTS.md README.md LICENSE NOTICE ./

RUN pnpm -r build

# Prune to production, by reinstalling from empty rather than by asking pnpm to
# subtract. `pnpm --prod install` rewrites each package's own `node_modules`
# links but leaves `node_modules/.pnpm` exactly as it was, and `.pnpm` is where
# the bytes are: doing it that way shipped TypeScript, Biome, vitest, jsdom,
# playwright-core, drizzle-kit and three copies of esbuild into the runtime
# image — 869MB, with nothing said, which is the failure the comment that used
# to be here described and did not catch. Deleting `node_modules` first makes
# the install build a `.pnpm` that holds production dependencies and nothing
# else.
#
# `sharp` (avatar hashing) resolves to the prebuilt `@img/sharp-linux-*`
# optional package for this platform, which needs no toolchain — that is why
# the runtime stage installs no build-essential, and why `--ignore-scripts` is
# safe here. CI proves the binary actually decodes, on both architectures.
#
# `|| true` belongs to `store prune` alone — pruning a cache mount is a
# best-effort tidy — and must never reach the install. Shell `||` binds to the
# whole `&&` list, so without the parentheses a failed production install exits
# 0 and the `COPY --from=builder` below ships whatever happens to be there.
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    find . -name node_modules -type d -prune -exec rm -rf '{}' + \
 && pnpm -r --prod --frozen-lockfile install --ignore-scripts \
 && (pnpm store prune || true)

# Install after dependency pruning, which removes every node_modules directory.
# Catalogue pins remain available when the deployed instance cannot reach npm.
#
# Every pin in the repository, both directions: the `pieces/` mappings a
# connection ingests through and the `sinks/` mappings one writes through. Each
# is installed into a private prefix of its own, with its reviewed runtime
# dependencies beside it (ADR 0028's 2026-09-14 amendment) — so three of the
# six sink pins bring packages of their own here, all licence-checked at
# install, and the layer is a few megabytes larger than it was. Twelve packages
# in all since hand-off 28 (seven read, five write-only); the build prints one
# `… installed` line for each, and the gate counts them. The script
# refuses a pin that cannot be described in the sandbox, which is the check that
# would have caught the Postgres and S3 bundles at `docker build` rather than at
# a customer's first upsert.
RUN node packages/pieces/host/dist/preinstall.js /app/pieces

# ---------------------------------------------------------------------------
# age
# ---------------------------------------------------------------------------
# The backup encryption tool, from the upstream release rather than Debian.
# Bookworm ships age 1.1, whose keys are X25519 only: a dump encrypted to one
# could be decrypted later by whoever keeps a copy until a quantum computer (or
# a classical break of elliptic curves) exists, and a backup is exactly the file
# somebody keeps for years. age 1.3 added hybrid post-quantum keys (ML-KEM-768
# with X25519, `age1pq1…`), and 1.4 makes them what `age-keygen` generates.
#
# Pinned by version and by the SHA-256 of each architecture's release tarball,
# so a re-tagged release fails the build rather than changing what encrypts
# every tenant's rows. The tarballs are also logged in Sigsum (`.proof` beside
# each asset on the release page). Downloaded with the base image's own Node
# rather than curl, so the stage adds no package, and in a stage of its own so
# the tarball never reaches a runtime layer. To bump: change the version and
# both sums together, from `sha256sum age-v<version>-linux-{amd64,arm64}.tar.gz`.
FROM node:22.23.5-bookworm-slim@sha256:e9f565d32859f0cbfb52125eafe8be39390f24dac302dc3cdf566e8ba3ab21ee AS age

RUN set -eu; \
    version=1.4.0; \
    arch="$(dpkg --print-architecture)"; \
    case "$arch" in \
      amd64) sum=63d2f666efd5456eff86c956449ecb322f2b6eb6c5a5af4714ebb318650867cd ;; \
      arm64) sum=2d6f8a8c3eb30f365103993601a71fce71e57eeccf6a4c43c42192f899eab436 ;; \
      *) echo "no pinned age release for $arch" >&2; exit 1 ;; \
    esac; \
    node -e 'fetch(process.argv[1]).then(async (r) => { if (!r.ok) throw new Error(`${r.status} ${r.url}`); require("node:fs").writeFileSync("/tmp/age.tar.gz", Buffer.from(await r.arrayBuffer())); })' \
      "https://github.com/FiloSottile/age/releases/download/v${version}/age-v${version}-linux-${arch}.tar.gz"; \
    echo "${sum}  /tmp/age.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/age.tar.gz -C /usr/local/bin --strip-components=1 age/age age/age-keygen; \
    mkdir -p /usr/local/share/doc/age; \
    tar -xzOf /tmp/age.tar.gz age/LICENSE > /usr/local/share/doc/age/LICENSE; \
    rm /tmp/age.tar.gz; \
    age --version

# ---------------------------------------------------------------------------
# runtime
# Chart PNGs need real fonts: a fontless image produces valid PNGs containing
# missing-glyph boxes. Provide system sans and the shared numeric/code face.
# ---------------------------------------------------------------------------
FROM node:22.23.5-bookworm-slim@sha256:e9f565d32859f0cbfb52125eafe8be39390f24dac302dc3cdf566e8ba3ab21ee AS runtime

ENV NODE_ENV=production \
    OCMGR_DATA_DIR=/data \
    OCMGR_DOCS_DIR=/app/docs

# Seven runtime packages plus age, and two of them are the reason `ocmgr
# backup` can run inside this container at all (ADR 0014).
#
# tini reaps the children a `serve` process can leave behind and forwards
# SIGTERM, which is what `ocmgr serve` waits on to shut down cleanly.
#
# `postgresql-client-17` comes from PGDG rather than from Debian, because
# bookworm ships 15 and **pg_dump refuses to dump a server newer than itself**:
# on the compose stack's `postgres:17` a Debian-packaged pg_dump writes nothing
# and exits with "server version 17; pg_dump version 15", which is a nightly
# backup that has never once run. The major is pinned to the server major the
# compose file and `render.yaml` both name; bump the two together.
#
# The repository is trusted through *this* file rather than through a key
# fetched at build time: `deploy/pgdg-ACCC4CF8.asc` is the PostgreSQL signing
# key (fingerprint B97B 0AFC AA1A 47F0 44F2 44A0 7FCC 7D46 ACCC 4CF8), vendored
# so the build depends on no key server and so a change to what signs our
# packages is a diff somebody reviews. apt reads an armoured key directly from
# `signed-by`, so nothing here needs gnupg, and the repository is fetched over
# http on purpose — the signature is what is trusted, and https to a mirror
# would only add a certificate store to the trust path.
#
# "A diff somebody reviews" is not a control on its own — an armoured key is
# 4 KB of base64 and nobody reads it — so the digest is pinned here and the
# *fingerprint* behind the digest is asserted by `test/pgdg-key.test.ts`, which
# parses the packet and computes it. Swapping the key for another one that apt
# would equally happily trust then fails the build rather than quietly changing
# who signs the `pg_dump` that reads every tenant's rows. Change the two
# together, in the same commit, with the fingerprint in the message.
#
# `age` is the encryption half: `pg_dump` writes to its stdin so the plaintext
# dump never touches the disk. It is not one of the apt packages: the `age`
# stage above fetches the upstream release (1.4, post-quantum keys), and its two
# static binaries are copied in before this step.
#
# fontconfig, fonts-dejavu-core, fonts-inter and fonts-jetbrains-mono provide
# chart text and numeric glyphs: a chart PNG names Inter, the open face nearest
# the system UI fonts the app is read in (`rasterFonts` in @ocmgr/chart-theme),
# with DejaVu behind it. tini and ca-certificates complete the seven packages.
# No toolchain: no gcc, no headers, no postgresql *server*.
# Print each installed package below so an uncached build verifies this list.
#
# The three `--version` calls at the end fail the *build* rather than the first
# backup at 03:00, if an apt pin ever resolves to the wrong major or `age` does
# not land.
COPY --from=age /usr/local/bin/age /usr/local/bin/age-keygen /usr/local/bin/
COPY --from=age /usr/local/share/doc/age/LICENSE /usr/local/share/doc/age/LICENSE
# A ZIP extracted with umask 077 leaves the public key unreadable by _apt.
COPY --chmod=0644 deploy/pgdg-ACCC4CF8.asc /usr/share/keyrings/pgdg.asc
RUN set -eu; \
    echo '0144068502a1eddd2a0280ede10ef607d1ec592ce819940991203941564e8e76  /usr/share/keyrings/pgdg.asc' \
      | sha256sum -c -; \
    echo 'deb [signed-by=/usr/share/keyrings/pgdg.asc] http://apt.postgresql.org/pub/repos/apt bookworm-pgdg main' \
      > /etc/apt/sources.list.d/pgdg.list; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      fontconfig fonts-dejavu-core fonts-inter fonts-jetbrains-mono \
      tini ca-certificates postgresql-client-17; \
    rm -rf /var/lib/apt/lists/*; \
    pg_dump --version; \
    pg_restore --version; \
    age --version; \
    dpkg-query -W -f='${binary:Package}: ${Status}\n' \
      fontconfig fonts-dejavu-core fonts-inter fonts-jetbrains-mono \
      tini ca-certificates postgresql-client-17

WORKDIR /app
COPY --from=builder --chown=node:node /app /app

# `ocmgr` on PATH, as a wrapper rather than a symlink into node_modules:
# the bin link pnpm creates is relative to a workspace package and moves when
# the layout does.
RUN printf '#!/bin/sh\nexec node /app/packages/cli/dist/bin.js "$@"\n' > /usr/local/bin/ocmgr \
 && chmod +x /usr/local/bin/ocmgr
RUN printf '#!/bin/sh\nexec node /app/packages/pieces/runner/dist/bin.js "$@"\n' > /usr/local/bin/ocmgr-piece-runner && chmod +x /usr/local/bin/ocmgr-piece-runner
COPY --chmod=0755 deploy/entrypoint.sh /usr/local/bin/ocmgr-entrypoint

# Exports, avatar cache and pre-migration dumps. Owned by `node` so a named
# volume mounted here inherits that ownership on first use.
RUN mkdir -p /data/pieces && chown -R node:node /data
# Image pieces are immutable to the app user; on-demand installs live in /data.
RUN chown -R root:root /app/pieces && chmod -R a+rX,a-w /app/pieces
VOLUME ["/data"]

USER node
# Validate pins and sandbox access as the runtime user, not the build-stage root.
RUN node packages/pieces/host/dist/image-check.js
EXPOSE 3000

# Provenance, in the only place a pulled image carries any: `docker image
# inspect` on a box nobody has the source on. Without these the published image
# says nothing about where it came from, that it is Apache-2.0, or which
# commit built it — and a registry UI shows an anonymous blob.
#
# The two build args are last on purpose. A `LABEL` that interpolates an `ARG`
# invalidates every layer from the point the arg is *used*, so they are used
# here, below the apt install and the `COPY --from=builder`: a new version
# stamp rebuilds this layer and nothing above it. They default rather than
# being required, because a self-hoster running `docker compose build app` has
# no tag and no reason to pass one; `scripts/evidence/image.sh` fills them in.
ARG OCMGR_VERSION=0.0.0-dev
ARG OCMGR_REVISION=unknown
RUN OCMGR_VERSION="$OCMGR_VERSION" OCMGR_REVISION="$OCMGR_REVISION" node packages/cli/scripts/stamp-version.mjs
LABEL org.opencontainers.image.title="Datum" \
      org.opencontainers.image.description="Community identity graph: connectors in, one member per person, and the graph out over REST, MCP and the CLI." \
      org.opencontainers.image.source="https://github.com/OCMGR/ocmgr" \
      org.opencontainers.image.url="https://ocmgr.com" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="${OCMGR_VERSION}" \
      org.opencontainers.image.revision="${OCMGR_REVISION}"

# The same probe `deploy/docker-compose.yml` uses, so `docker run … serve` and
# any orchestrator that is not compose get a liveness signal too. `/healthz` is
# the process plus `select 1`, and needs no credential. Only `serve` answers it:
# a container running `ocmgr worker` from this image needs its healthcheck
# disabled (`--no-healthcheck`, or `healthcheck: {disable: true}` in compose, as
# the scale-out comment in `deploy/docker-compose.yml` shows), and its liveness
# is the `system.canary` heartbeat in `ocmgr jobs status`.
HEALTHCHECK --interval=15s --timeout=5s --start-period=40s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:3000/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"


ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/ocmgr"]
CMD ["--help"]
