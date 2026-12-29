#!/usr/bin/env bash
# Run every model configuration, or the ones whose names start with an argument.
# A configuration named *.fail-* must find a counterexample; every other one must pass.
# Needs Java 11 or later and TLA2TOOLS_JAR, the path of tla2tools.jar
# (https://github.com/tlaplus/tlaplus/releases/tag/v1.8.0).
set -euo pipefail
cd "$(dirname "$0")"
: "${TLA2TOOLS_JAR:?Set TLA2TOOLS_JAR to the path of tla2tools.jar}"
jar=$(realpath "$TLA2TOOLS_JAR")
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
failed=0
for cfg in configs/"${1:-}"*.cfg; do
  name=$(basename "$cfg" .cfg)
  module=${name%%.*}
  start=$SECONDS
  # TLC writes its trace files beside the module, so give each run a copy.
  mkdir "$scratch/$name"
  cp ./*.tla "$cfg" "$scratch/$name/"
  code=0
  (cd "$scratch/$name" && java -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers "${WORKERS:-auto}" \
    -deadlock -config "$name.cfg" "$module.tla") >"$scratch/$name.log" 2>&1 || code=$?
  # 0 is a complete search with nothing found; 12 is a broken invariant and 13
  # a broken rule about one step.
  case "$name" in *.fail-*) want='12 or 13' ;; *) want=0 ;; esac
  if [[ " $want " == *" $code "* ]]; then
    echo "ok   $name ($((SECONDS - start)) s, $(grep -oE '[0-9]+ distinct states found' "$scratch/$name.log" | tail -1))"
  else
    echo "FAIL $name: TLC exit $code, expected $want"
    tail -60 "$scratch/$name.log"
    failed=1
  fi
done
exit "$failed"
