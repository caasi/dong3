#!/usr/bin/env bash
# Check the TLA+ model of versions, undo and page events (tools/quiver/tla/Versions.tla).
# Versions.cfg must find no error. NoGuard.cfg drops the undo guard, and must break the invariant:
# that run shows why the guard is necessary.
#
# Usage: bash tools/quiver/test-tla.sh
# It needs tla-ts (npm install --global tla-ts) on PATH.
set -euo pipefail

here=$(cd "$(dirname "$0")/tla" && pwd)
cd "$here"
tla-ts -config Versions.cfg Versions.tla
status=0
tla-ts -config NoGuard.cfg Versions.tla > /dev/null || status=$?
# 12: an invariant is violated.
if [ "$status" -ne 12 ]; then
  echo "NoGuard.cfg gave exit status $status, not 12: the model no longer shows why the guard is necessary." >&2
  exit 1
fi
echo "NoGuard.cfg breaks the invariant, as expected."
