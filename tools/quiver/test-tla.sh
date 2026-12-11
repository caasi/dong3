#!/usr/bin/env bash
# Check the TLA+ models of quiver: versions, undo and page events (tools/quiver/tla/Versions.tla), a
# page that follows a view name (tools/quiver/tla/ViewNames.tla), and a page that applies each move of
# the name in place (tools/quiver/tla/ViewDeltas.tla).
# Versions.cfg, ViewNames.cfg and ViewDeltas.cfg must find no error. Each other configuration drops one
# guard and must break a property: these runs show why each guard is necessary.
#
# Usage: bash tools/quiver/test-tla.sh
# It needs tla-ts (npm install --global tla-ts) on PATH.
set -euo pipefail

here=$(cd "$(dirname "$0")/tla" && pwd)
cd "$here"
tla-ts -config Versions.cfg Versions.tla
tla-ts -config ViewNames.cfg ViewNames.tla
tla-ts -config ViewDeltas.cfg ViewDeltas.tla
# A configuration, a model, and the property that it must break. TLC gives exit status 12 for an
# invariant, and 13 for an action property and for a temporal property alike, so the check reads the
# name of the property in the output.
must_break() {
  local out status=0
  out=$(tla-ts -config "$1" "$2" 2>&1) || status=$?
  if [ "$status" -eq 0 ] || ! grep --quiet --fixed-strings "$3 is violated" <<< "$out"; then
    echo "$1 did not break $3 (exit status $status): the model no longer shows why the guard is necessary." >&2
    exit 1
  fi
  echo "$1 breaks $3, as expected."
}
must_break NoGuard.cfg Versions.tla Inv
must_break NoGuardViews.cfg ViewNames.tla Inv
# A change applied to a page that does not show its "from" view: the page shows a mix.
must_break NoBaseCheck.cfg ViewDeltas.tla Inv
# An undo moves the name back to a view that the page shows, so "from" matches an old event: only the id
# keeps the page from going back.
must_break NoEventGuard.cfg ViewDeltas.tla NoBack
must_break NoAnswerGuard.cfg ViewDeltas.tla Inv
