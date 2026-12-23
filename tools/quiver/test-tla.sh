#!/usr/bin/env bash
# Check the TLA+ models of quiver: versions and undo (tools/quiver/tla/Versions.tla), and a page that
# shows the view of its URL while the server holds the place of its event stream (#190, tools/quiver/tla/NavPage.tla),
# what a second graph adds (tools/quiver/tla/NavGraphs.tla), a page of one view that follows the newest descendant of its
# view (tools/quiver/tla/NavParent.tla), two such pages, one of them notified in a batch (tools/quiver/tla/NavBatch.tla),
# and a request of the server to one page with its answer (#193, tools/quiver/tla/Ask.tla).
# Each model checks one concern and takes the others as assumptions: the header of each model says which.
# The passing configurations must find no error. Each other configuration drops one rule and must break a property:
# these runs show why each rule is necessary. Each run takes under one minute with tla-ts.
#
# Usage: bash tools/quiver/test-tla.sh
# It needs tla-ts (npm install --global tla-ts) on PATH.
set -euo pipefail

here=$(cd "$(dirname "$0")/tla" && pwd)
cd "$here"
tla-ts -config Versions.cfg Versions.tla
tla-ts -config NavPage.cfg NavPage.tla
tla-ts -config NavPageWide.cfg NavPage.tla
tla-ts -config NavGraphs.cfg NavGraphs.tla
tla-ts -config NavParent.cfg NavParent.tla
tla-ts -config NavBatch.cfg NavBatch.tla
tla-ts -config Ask.cfg Ask.tla
# NavPageBig.cfg (3 acts of the human, 2 go, 2 drops) passes too, in about 65 s with 10 GB of heap: run it by hand after a
# change of the model. NavGraphsBig.cfg (2 acts of the human, 2 go) passes with TLC in about 4 minutes:
# java -Xmx8g -jar "$TLA2TOOLS_JAR" -workers 8 -metadir <scratch dir> -config NavGraphsBig.cfg NavGraphs.tla
# A configuration, a model, and the property that it must break. TLC gives exit status 12 for an
# invariant, and 13 for an action property and for a temporal property alike, so the check reads the
# name of the property in the output.
must_break() {
  local out status=0
  out=$(tla-ts -config "$1" "$2" 2>&1) || status=$?
  if [ "$status" -eq 0 ] || ! grep --quiet --extended-regexp "$3 (is|was) violated" <<< "$out"; then
    echo "$1 did not break $3 (exit status $status): the model no longer shows why the guard is necessary." >&2
    exit 1
  fi
  echo "$1 breaks $3, as expected."
}
must_break NoGuard.cfg Versions.tla Inv
# NavPage.tla. Each rule that is turned off here is a rule of the server in quiver.mjs.
must_break NavPageNoSrvMove.cfg NavPage.tla FollowHead
must_break NavPageNoSrvGo.cfg NavPage.tla Bound
must_break NavPageNoUseLei.cfg NavPage.tla FollowHead
must_break NavPageNoLeiAt.cfg NavPage.tla FollowHead
must_break NavPageNoReopens.cfg NavPage.tla HintOK
# NavGraphs.tla: what a cam.go to another graph adds.
must_break NavGraphsNoNotifyByStream.cfg NavGraphs.tla HintOK
must_break NavGraphsNoLeiAnyGraph.cfg NavGraphs.tla FollowHead
# NavParent.tla: the rules of NavPage.tla for a page of one view, and the newest descendant. The largest id of the graph
# is not the newest view of a page of one view.
must_break NavParentNoSrvMove.cfg NavParent.tla FollowHead
must_break NavParentNoSrvGo.cfg NavParent.tla Bound
must_break NavParentNoUseLei.cfg NavParent.tla FollowHead
must_break NavParentNoLeiAt.cfg NavParent.tla FollowHead
must_break NavParentNoReopens.cfg NavParent.tla HintOK
must_break NavParentGraphMax.cfg NavParent.tla HintOK
# NavBatch.tla: the newest child is not enough, and with a fork two pages can end at different views.
must_break NavBatchChild.cfg NavBatch.tla BatchAtNewest
must_break NavBatchSame.cfg NavBatch.tla SamePlace
# Ask.tla. Each rule that is turned off here is a rule of cam.snapshot in quiver.mjs. tla-ts prints "was violated" for a
# temporal property.
must_break AskNoCheckId.cfg Ask.tla Match
must_break AskNoLimit.cfg Ask.tla Ends
