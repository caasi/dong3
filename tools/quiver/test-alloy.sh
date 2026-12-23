#!/usr/bin/env bash
# Check the Alloy models of the quiver store (tools/quiver/alloy/*.als).
# Each run and check in the model has an expect, so exit 0 means that each one gave the expected result.
#
# Usage: ALLOY_JAR=/path/to/org.alloytools.alloy.dist.jar bash tools/quiver/test-alloy.sh
# The jar comes from the releases of AlloyTools/org.alloytools.alloy (version 6.2.0 was used).
set -euo pipefail

if [ -z "${ALLOY_JAR:-}" ] || [ ! -f "$ALLOY_JAR" ]; then
  echo "ALLOY_JAR must give the path of the Alloy jar." >&2
  exit 2
fi
here=$(cd "$(dirname "$0")" && pwd)
out=$(mktemp --directory)
trap 'rm -rf -- "$out"' EXIT
# Alloy writes one line for each command, and each error, to stderr.
for model in store bc versions views; do
  java --enable-native-access=ALL-UNNAMED -jar "$ALLOY_JAR" exec --force --type text --output "$out/$model" "$here/alloy/$model.als"
done
# parent.als needs Glucose: the default solver, SAT4J, is much slower on it. With Glucose it takes about 3 minutes.
java --enable-native-access=ALL-UNNAMED -jar "$ALLOY_JAR" exec --force --solver glucose --type text --output "$out/parent" "$here/alloy/parent.als"
