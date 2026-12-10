#!/usr/bin/env bash
# Checks the TLA+ model of the restart watcher (tla/Restart.tla, #146) with TLC:
# - the guard as daemon.mjs has it (rule 15, Guard "late"): no error for NoStaleStart, Limit and Counted
#   (only a timer spawn is counted, also when a timer adopts a process that a person started), and
#   TimersBlocked is violated (the timers still start the backend again, so a guard that blocks every
#   timer start fails here);
# - no guard ("off"), a check when the timer fires ("fire"), or a check before the await of answers()
#   ("start", daemon.mjs version 9; a session register breaks it): TLC finds a violation of NoStaleStart
#   and of Limit;
# - a push also with an adopt and with an answering URL ("adopt", the code before 23da2a1): TLC finds a
#   violation of Counted. This shows that Counted can fail.
# Each invariant gets its own run, because TLC stops at the first violation.
# Usage: test-restart-model.sh <path of tla2tools.jar>
set -euo pipefail

jar=${1:?usage: test-restart-model.sh <path of tla2tools.jar>}
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

# TLC finds a config only next to the spec, so each run works on a copy in $work.
cp "$here/tla/Restart.tla" "$work/"

# run <name> <Guard> [<invariant>]: prints the result line of TLC, or nothing.
# With an invariant, the run checks only that one; without, the invariants of Restart.cfg.
run() {
  if [[ -n ${3:-} ]]; then
    sed -e "s/^CONSTANTS Guard = \"late\"/CONSTANTS Guard = \"$2\"/" -e '/^INVARIANT/d' "$here/tla/Restart.cfg" > "$work/$1.cfg"
    echo "INVARIANT $3" >> "$work/$1.cfg"
  else
    sed -e "s/^CONSTANTS Guard = \"late\"/CONSTANTS Guard = \"$2\"/" "$here/tla/Restart.cfg" > "$work/$1.cfg"
  fi
  # Two workers: the model is small, and a larger number takes CPU from other work on the host.
  (cd "$work" && java -XX:+UseParallelGC -cp "$jar" tlc2.TLC -config "$1.cfg" -metadir "meta-$1" \
    -workers 2 Restart.tla > "$1.out" 2>&1) || true
  grep -E 'No error has been found|is violated' "$work/$1.out" | head -1 || true
}

fail=0
expect() {  # expect <name> <Guard> <pass|invariant that must fail>
  local got want
  if [[ $3 == pass ]]; then got=$(run "$1" "$2"); want='no error'; else got=$(run "$1" "$2" "$3"); want="a violation of $3"; fi
  if [[ $3 == pass && $got == *'No error has been found'* ]] || [[ $3 != pass && $got == *"Invariant $3 is violated"* ]]; then
    echo "ok: $1: $got"
  else
    echo "FAIL: $1: expected $want, got: ${got:-no result (see TLC output below)}"
    cat "$work/$1.out"
    fail=1
  fi
}

expect daemon late pass
expect daemon-restarts late TimersBlocked
expect no-guard-stale off NoStaleStart
expect no-guard-limit off Limit
expect at-fire-stale fire NoStaleStart
expect at-fire-limit fire Limit
expect before-await-stale start NoStaleStart
expect before-await-limit start Limit
expect push-on-adopt adopt Counted
exit "$fail"
