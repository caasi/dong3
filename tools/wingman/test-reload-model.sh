#!/usr/bin/env bash
# Checks the TLA+ model of a reload (tla/Reload.tla, #125) with TLC:
# - the guards as daemon.mjs has them: no error;
# - rule 13 (WaitEns) off, or rule 14 (Hold) off: TLC finds a violation.
# Usage: test-reload-model.sh <path of tla2tools.jar>
set -euo pipefail

jar=${1:?usage: test-reload-model.sh <path of tla2tools.jar>}
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

# TLC finds a config only next to the spec, so each run works on a copy in $work.
cp "$here/tla/Reload.tla" "$work/"

# run <name> <WaitEns> <Hold>: prints the result line of TLC, or nothing
run() {
  sed -e "s/^CONSTANTS WaitEns = TRUE/CONSTANTS WaitEns = $2/" -e "s/^Hold = TRUE/Hold = $3/" \
    "$here/tla/Reload.cfg" > "$work/$1.cfg"
  (cd "$work" && java -XX:+UseParallelGC -cp "$jar" tlc2.TLC -config "$1.cfg" -metadir "meta-$1" \
    -workers auto Reload.tla > "$1.out" 2>&1) || true
  grep -E 'No error has been found|is violated|were violated' "$work/$1.out" | head -1 || true
}

fail=0
expect() {  # expect <name> <WaitEns> <Hold> <pass|fail>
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

expect daemon TRUE TRUE pass
expect no-rule-13 FALSE TRUE fail
expect no-rule-14 TRUE FALSE fail
exit "$fail"
