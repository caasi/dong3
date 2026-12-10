#!/usr/bin/env bash
# Check the TLA+ models of quiver: versions, undo and page events (tools/quiver/tla/Versions.tla), and a
# page that follows a view name (tools/quiver/tla/ViewNames.tla).
# Versions.cfg and ViewNames.cfg must find no error. NoGuard.cfg and NoGuardViews.cfg each drop one guard,
# and must break the invariant: these runs show why each guard is necessary.
#
# Usage: bash tools/quiver/test-tla.sh
# It needs tla-ts (npm install --global tla-ts) on PATH.
set -euo pipefail

here=$(cd "$(dirname "$0")/tla" && pwd)
cd "$here"
tla-ts -config Versions.cfg Versions.tla
tla-ts -config ViewNames.cfg ViewNames.tla
# A model and a configuration that must break the invariant (exit status 12).
must_break() {
  local status=0
  tla-ts -config "$1" "$2" > /dev/null || status=$?
  if [ "$status" -ne 12 ]; then
    echo "$1 gave exit status $status, not 12: the model no longer shows why the guard is necessary." >&2
    exit 1
  fi
  echo "$1 breaks the invariant, as expected."
}
must_break NoGuard.cfg Versions.tla
must_break NoGuardViews.cfg ViewNames.tla
