#!/usr/bin/env bash
# Check the Lean models of quiver (tools/quiver/lean/). They prove, for every size, some checks of the
# Alloy models and Q1 of Versions.tla. The header of each model names its checks. The build also makes
# the oracle of test-oracle.mjs.
# No theorem of the models may use `sorry`. Each file in lean/controls/ gives a theorem a weaker
# hypothesis and must fail to type-check: the statement of the theorem needs that hypothesis.
#
# Usage: bash tools/quiver/test-lean.sh
# It needs elan on PATH (https://github.com/leanprover/elan). elan installs the Lean version that
# lean/lean-toolchain gives.
set -euo pipefail

cd "$(dirname "$0")/lean"
lake build
# Lean writes its errors to stdout, so show the output when the check fails.
out=$(lake env lean Axioms.lean 2>&1) || { echo "$out" >&2; echo "Axioms.lean failed." >&2; exit 1; }
echo "$out"
if ! grep --quiet --extended-regexp '^theorems: [1-9][0-9]*, with sorry: \[\]$' <<< "$out"; then
  echo "A theorem uses sorry, or Axioms.lean found no theorem." >&2
  exit 1
fi
# A control and the line of the term that must not type-check.
must_fail() {
  local out status=0
  out=$(lake env lean "controls/$1" 2>&1) || status=$?
  if [ "$status" -eq 0 ] || ! grep --quiet --fixed-strings "controls/$1:$2:" <<< "$out" ||
     ! grep --quiet 'type mismatch' <<< "$out"; then
    echo "controls/$1 did not fail at line $2 with a type mismatch (exit status $status): the theorem no longer needs the hypothesis." >&2
    echo "$out" >&2
    exit 1
  fi
  echo "controls/$1 fails, as expected."
}
must_fail NoPreserve.lean 7
must_fail NoGuard.lean 7
