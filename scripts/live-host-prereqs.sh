#!/usr/bin/env bash
# Install disposable test hosts once per CI machine. Never change the workspace Node.
set -euo pipefail

NODE_VERSION=24.24.0
OPENCLAW_VERSION=2026.12.16
IRC_VERSION=2026.12.16
HERMES_REV=6030806d3896835294d4af8f54e28b274cc29bf6
# Hermes pins its dependencies, with overrides, in uv.lock; uv installs exactly that.
UV_VERSION=0.14.0
uv_sha256() {
  case $1 in
    aarch64-apple-darwin) echo 9f29a3f22aff771cb5695eb5e3f77e359177e6d09ea0278b0aa3928ec6b63fb1 ;;
    x86_64-apple-darwin) echo 07fdb9ee2c47f75a690aa112499a47795d16f4d4c6003e1fb039d129a7f75f45 ;;
    x86_64-unknown-linux-gnu) echo 5ef099434875a9c9178db4c6d058b829f9b0619aaf9258ee38dec848acc216b9 ;;
    aarch64-unknown-linux-gnu) echo 8c02faed8eca1fba99194a9ee56c4795ff78d894bb28559cc2898257d7a88fef ;;
  esac
}
# This revision gates its core dependencies on Python 3.14.
HERMES_PYTHON=${DATUM_LIVE_PYTHON:-3.14}

DIR=${OCMGR_LIVE_HOSTS_DIR:-"$HOME/.ocmgr/live-hosts"}
NODE="$DIR/node/bin/node"
CLAW="$DIR/bin/openclaw"
IRC="$DIR/irc/package"
PY="$DIR/hermes-venv/bin/python"
SRC="$DIR/hermes-agent"
VERSIONS="$DIR/versions"
UV="$DIR/uv/uv"

die() { echo "live-host-prereqs: $*" >&2; exit 1; }
recorded() { [[ -f "$VERSIONS" ]] && grep -Fxq "$1=$2" "$VERSIONS"; }
node_ok() { [[ -x "$NODE" && $("$NODE" --version) == "v$NODE_VERSION" ]]; }
package_ok() {
  [[ -f "$1/package.json" ]] &&
    "$NODE" -e 'process.exit(require(process.argv[1]).version === process.argv[2] ? 0 : 1)' "$1/package.json" "$2"
}
hermes_ok() {
  [[ -x "$PY" ]] && HERMES_DISABLE_LAZY_INSTALLS=1 HERMES_HOME="$DIR/check-profile" \
    "$PY" -IB -c 'import mcp, httpx2, gateway.run; from aiohttp import web'
}

[[ "$DIR" != *"'"* && "$DIR" != *$'\n'* ]] || die 'choose an installation path without single quotes or newlines'
[[ "$DIR" == /* && "$DIR" != / ]] || die 'OCMGR_LIVE_HOSTS_DIR must be an absolute installation directory'
if [[ ${1:-} == --check && $# == 1 ]]; then
  failed=0
  problem() { echo "Missing or broken: $*" >&2; failed=1; }
  node_ok || problem "$NODE v$NODE_VERSION"
  if ! "$CLAW" --version || ! package_ok "$DIR/openclaw/node_modules/openclaw" "$OPENCLAW_VERSION"; then
    problem "$CLAW $OPENCLAW_VERSION"
  fi
  if ! package_ok "$IRC" "$IRC_VERSION" || [[ ! -f "$IRC/openclaw.plugin.json" ]]; then
    problem "$IRC $IRC_VERSION"
  fi
  [[ $(git -C "$SRC" rev-parse HEAD 2>/dev/null) == "$HERMES_REV" ]] || problem "$SRC $HERMES_REV"
  hermes_ok || problem "$PY with Hermes, MCP and aiohttp"
  [[ -r "$DIR/env" ]] || problem "$DIR/env"
  exit "$failed"
fi
[[ $# == 0 ]] || die 'usage: scripts/live-host-prereqs.sh [--check]'

for tool in curl tar git; do
  command -v "$tool" >/dev/null || die "install $tool and put it on PATH"
done
if command -v sha256sum >/dev/null; then
  checksum=(sha256sum)
elif command -v shasum >/dev/null; then
  checksum=(shasum -a 256)
else
  die 'install shasum or sha256sum'
fi
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) platform=darwin-arm64 uv_target=aarch64-apple-darwin ;;
  Darwin-x86_64) platform=darwin-x64 uv_target=x86_64-apple-darwin ;;
  Linux-x86_64) platform=linux-x64 uv_target=x86_64-unknown-linux-gnu ;;
  Linux-aarch64|Linux-arm64) platform=linux-arm64 uv_target=aarch64-unknown-linux-gnu ;;
  *) die 'need macOS or Linux on arm64 or x86_64' ;;
esac
mkdir -p "$DIR/bin"
tmp=$(mktemp -d "$DIR/.install.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT

if ! recorded node "$NODE_VERSION" || ! node_ok; then
  archive="node-v$NODE_VERSION-$platform.tar.gz"
  base="https://nodejs.org/dist/v$NODE_VERSION"
  (
    cd "$tmp"
    curl -fsS "$base/$archive" -o "$archive"
    curl -fsS "$base/SHASUMS256.txt" -o sums
    awk -v file="$archive" '$2 == file {print $1 "  " file}' sums > checksum
    "${checksum[@]}" -c checksum || die "checksum failed for $archive"
    tar -xzf "$archive"
  )
  [[ ! -e "$DIR/node" ]] || mv "$DIR/node" "$tmp/previous-node"
  mv "$tmp/node-v$NODE_VERSION-$platform" "$DIR/node"
  node_ok || die "expected Node $NODE_VERSION"
fi

export PATH="$DIR/node/bin:$PATH"
export npm_config_registry=https://registry.npmjs.org/
mkdir -p "$DIR/openclaw"
if ! recorded openclaw "$OPENCLAW_VERSION" ||
  ! package_ok "$DIR/openclaw/node_modules/openclaw" "$OPENCLAW_VERSION" ||
  [[ ! -f "$DIR/openclaw/node_modules/openclaw/openclaw.mjs" ]]; then
  npm install --prefix "$DIR/openclaw" --no-audit --no-fund "openclaw@$OPENCLAW_VERSION"
fi
cat > "$CLAW" <<'WRAPPER'
#!/usr/bin/env bash
set -euo pipefail
DIR=$(cd "$(dirname "$0")/.." && pwd)
export PATH="$DIR/node/bin:$PATH"
exec "$DIR/node/bin/node" "$DIR/openclaw/node_modules/openclaw/openclaw.mjs" "$@"
WRAPPER
chmod 755 "$CLAW"

if ! recorded irc "$IRC_VERSION" || ! package_ok "$IRC" "$IRC_VERSION" || [[ ! -f "$IRC/openclaw.plugin.json" ]]; then
  (
    cd "$tmp"
    archive=$(npm pack --ignore-scripts "@openclaw/irc@$IRC_VERSION")
    tar -xzf "$archive"
  )
  mkdir -p "$DIR/irc"
  [[ ! -e "$IRC" ]] || mv "$IRC" "$tmp/previous-irc"
  mv "$tmp/package" "$IRC"
fi

if [[ ! -d "$SRC/.git" ]]; then
  git init -q "$SRC"
fi
origin=https://github.com/NousResearch/hermes-agent.git
if ! git -C "$SRC" remote get-url origin >/dev/null 2>&1; then
  git -C "$SRC" remote add origin "$origin"
fi
[[ $(git -C "$SRC" remote get-url origin) == "$origin" ]] || die "unexpected Hermes origin in $SRC"
if [[ $(git -C "$SRC" rev-parse HEAD 2>/dev/null || true) != "$HERMES_REV" ]]; then
  git -C "$SRC" fetch --depth 1 origin "$HERMES_REV"
  git -C "$SRC" checkout -q --detach "$HERMES_REV"
fi
# Keep the Hermes pins until its install below succeeds.
{
  printf 'node=%s\nopenclaw=%s\nirc=%s\n' "$NODE_VERSION" "$OPENCLAW_VERSION" "$IRC_VERSION"
  if [[ -f "$VERSIONS" ]]; then grep -E '^(hermes|python)=' "$VERSIONS" || true; fi
} > "$tmp/versions"
mv "$tmp/versions" "$VERSIONS"
if [[ ! -x "$UV" || $("$UV" --version) != "uv $UV_VERSION"* ]]; then
  archive="uv-$uv_target.tar.gz"
  (
    cd "$tmp"
    curl -fsSL "https://github.com/astral-sh/uv/releases/download/$UV_VERSION/$archive" -o "$archive"
    echo "$(uv_sha256 "$uv_target")  $archive" | "${checksum[@]}" -c - || die "checksum failed for $archive"
    tar -xzf "$archive"
  )
  rm -rf "$DIR/uv"
  mv "$tmp/uv-$uv_target" "$DIR/uv"
fi
if ! recorded hermes "$HERMES_REV" || ! recorded python "$HERMES_PYTHON" || ! hermes_ok; then
  # The locked environment, editable (this revision refuses ordinary wheels),
  # with MCP support. uv finds that Python or downloads a managed build, so
  # Debian's separate venv package and root access are not needed.
  (
    cd "$SRC"
    UV_PROJECT_ENVIRONMENT="$DIR/hermes-venv" "$UV" sync --frozen --no-dev --extra mcp \
      --python "$HERMES_PYTHON" --quiet
  )
  hermes_ok || die "Hermes gateway imports failed with Python $HERMES_PYTHON"
fi

printf 'node=%s\nopenclaw=%s\nirc=%s\nhermes=%s\npython=%s\n' \
  "$NODE_VERSION" "$OPENCLAW_VERSION" "$IRC_VERSION" "$HERMES_REV" "$HERMES_PYTHON" > "$VERSIONS"
printf "DATUM_HERMES_PYTHON='%s'\nDATUM_OPENCLAW='%s'\nDATUM_IRC_PLUGIN='%s'\n" \
  "$PY" "$CLAW" "$IRC" > "$DIR/env"
sed 's/^/export /' "$DIR/env"
if [[ "$DIR" != "$HOME/.ocmgr/live-hosts" ]]; then
  printf 'export OCMGR_LIVE_HOSTS_ENV=%q\n' "$DIR/env"
fi
echo "ci:local reads $DIR/env automatically (set OCMGR_LIVE_HOSTS_ENV for a custom directory)."
