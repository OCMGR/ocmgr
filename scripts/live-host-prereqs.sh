#!/usr/bin/env bash
# Install disposable test hosts once per CI machine. Never change the workspace Node.
set -euo pipefail

NODE_VERSION=24.24.0
OPENCLAW_VERSION=2026.12.16
IRC_VERSION=2026.12.16
HERMES_REV=6030806d3896835294d4af8f54e28b274cc29bf6

DIR=${OCMGR_LIVE_HOSTS_DIR:-"$HOME/.ocmgr/live-hosts"}
NODE="$DIR/node/bin/node"
CLAW="$DIR/bin/openclaw"
IRC="$DIR/irc/package"
PY="$DIR/hermes-venv/bin/python"
SRC="$DIR/hermes-agent"
VERSIONS="$DIR/versions"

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
  package_ok "$IRC" "$IRC_VERSION" && [[ -f "$IRC/openclaw.plugin.json" ]] || problem "$IRC $IRC_VERSION"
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
python=
for candidate in "${DATUM_LIVE_PYTHON:-}" python3.14 python3.13 python3.12 python3.11; do
  if [[ -n "$candidate" ]] && command -v "$candidate" >/dev/null &&
    "$candidate" -c 'import sys, venv; sys.exit(not (3,11) <= sys.version_info[:2] < (3,15))' 2>/dev/null; then
    python=$(command -v "$candidate")
    break
  fi
done
[[ -n "$python" ]] || die 'install Python 3.11–3.14 with venv or set DATUM_LIVE_PYTHON'
python_version=$("$python" -c 'import platform; print(platform.python_version())')

case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) platform=darwin-arm64 ;;
  Darwin-x86_64) platform=darwin-x64 ;;
  Linux-x86_64) platform=linux-x64 ;;
  Linux-aarch64|Linux-arm64) platform=linux-arm64 ;;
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
# Keep the successful pins if a new machine still needs its wheel directory.
{
  printf 'node=%s\nopenclaw=%s\nirc=%s\n' "$NODE_VERSION" "$OPENCLAW_VERSION" "$IRC_VERSION"
  if [[ -f "$VERSIONS" ]]; then grep -E '^(hermes|python)=' "$VERSIONS" || true; fi
} > "$tmp/versions"
mv "$tmp/versions" "$VERSIONS"
if ! recorded hermes "$HERMES_REV" || ! recorded python "$python_version" || [[ ! -x "$PY" ]] ||
  ! "$PY" -IB -c 'from importlib.util import find_spec; import sys; sys.exit(not all(map(find_spec, ("gateway", "mcp", "aiohttp", "httpx2"))))'; then
  # This revision rejects non-editable wheels in setup.py. Keep the source
  # checkout and install build and runtime dependencies from local wheels only.
  wheels=${OCMGR_LIVE_WHEELS:-"$DIR/wheels"}
  [[ "$wheels" == /* && -d "$wheels" ]] || die "put Hermes build and runtime wheels in $wheels (see plugins/README.md)"
  if [[ -e "$DIR/hermes-venv" ]] && ! recorded python "$python_version"; then
    mv "$DIR/hermes-venv" "$tmp/previous-venv"
  fi
  "$python" -m venv "$DIR/hermes-venv" || die 'install the venv package for the selected Python'
  # Hermes declares pre-3.14 interpreters for upgrades but omits core deps
  # there. Include those pins, especially aiohttp for the webhook gateway
  # with HERMES_DISABLE_LAZY_INSTALLS=1. Preserve the platform markers.
  "$PY" - "$SRC/pyproject.toml" > "$tmp/core.txt" <<'PYTHON'
import sys, tomllib
if sys.version_info < (3, 14):
    with open(sys.argv[1], 'rb') as source:
        for dep in tomllib.load(source)['project']['dependencies']:
            print(dep.replace("python_version >= '3.14'", "python_version >= '3.11'"))
PYTHON
  PIP_CONFIG_FILE=/dev/null PIP_NO_INDEX=1 PIP_FIND_LINKS='' \
    "$PY" -m pip install --no-index --find-links "$wheels" -r "$tmp/core.txt" -e "${SRC}[mcp]"
  hermes_ok || die 'Hermes gateway imports failed. Try DATUM_LIVE_PYTHON=python3.14'
fi

printf 'node=%s\nopenclaw=%s\nirc=%s\nhermes=%s\npython=%s\n' \
  "$NODE_VERSION" "$OPENCLAW_VERSION" "$IRC_VERSION" "$HERMES_REV" "$python_version" > "$VERSIONS"
printf "DATUM_HERMES_PYTHON='%s'\nDATUM_OPENCLAW='%s'\nDATUM_IRC_PLUGIN='%s'\n" \
  "$PY" "$CLAW" "$IRC" > "$DIR/env"
sed 's/^/export /' "$DIR/env"
if [[ "$DIR" != "$HOME/.ocmgr/live-hosts" ]]; then
  printf 'export OCMGR_LIVE_HOSTS_ENV=%q\n' "$DIR/env"
fi
echo "ci:local reads $DIR/env automatically (set OCMGR_LIVE_HOSTS_ENV for a custom directory)."
