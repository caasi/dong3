#!/usr/bin/env bash
# Checks the TLA+ model of streaming ASR (tla/Stream.tla, #169) with TLC:
# - the guards as page.html and voice.mjs have them: no error;
# - PageSerial off, or CheckCount off: TLC finds a violation.
# Usage: test-stream-model.sh <path of tla2tools.jar>
set -euo pipefail

jar=${1:?usage: test-stream-model.sh <path of tla2tools.jar>}
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

# TLC finds a config only next to the spec, so each run works on a copy in $work.
cp "$here/tla/Stream.tla" "$work/"

# run <name> <PageSerial> <CheckCount>: prints the result line of TLC, or nothing
run() {
  sed -e "s/^CONSTANTS PageSerial = TRUE/CONSTANTS PageSerial = $2/" -e "s/^CONSTANTS CheckCount = TRUE/CONSTANTS CheckCount = $3/" \
    "$here/tla/Stream.cfg" > "$work/$1.cfg"
  (cd "$work" && java -XX:+UseParallelGC -cp "$jar" tlc2.TLC -config "$1.cfg" -metadir "meta-$1" \
    -workers auto Stream.tla > "$1.out" 2>&1) || true
  grep -E 'No error has been found|is violated|were violated' "$work/$1.out" | head -1 || true
}

fail=0
expect() {  # expect <name> <PageSerial> <CheckCount> <pass|fail>
  local got
  got=$(run "$1" "$2" "$3")
  if [[ $4 == pass && $got == *'No error has been found'* ]] || [[ $4 == fail && $got == *violated* ]]; then
    echo "ok: $1: $got"
  else
    echo "FAIL: $1: expected $4, got: ${got:-no result (see TLC output below)}"
    cat "$work/$1.out"
    fail=1
  fi
}

expect code TRUE TRUE pass
expect no-page-serial FALSE TRUE fail
expect no-check-count TRUE FALSE fail
exit "$fail"
