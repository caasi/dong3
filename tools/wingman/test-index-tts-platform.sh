#!/usr/bin/env bash
# Checks plugins/wingman/examples/tts/index-tts-platform.sh with a fake platform checkout and a fake python:
# - without --profile, the server gets the streaming deploy file; --profile quality-segment gives the
#   quality-segment file;
# - the two GPU shares replace the shares of stage 0 and stage 1, by their order in the file, also when the
#   platform gives both stages the same share; STAGE0_GPU and STAGE1_GPU change them;
# - an unknown profile, a deploy file without exactly two shares, and a deploy file whose shares differ from
#   the shares of the platform that the defaults were made for, stop the script before the server.
# Usage: bash tools/wingman/test-index-tts-platform.sh
set -euo pipefail
script=$(realpath "$(dirname "$0")/../../plugins/wingman/examples/tts/index-tts-platform.sh")
work=$(mktemp --directory)
trap 'rm -r -- "$work"' EXIT
deploy=$work/platform/sources/index-tts-2.5-vllm-omni/vllm_omni/deploy
mkdir -p "$deploy" "$work/env/bin" "$work/model" "$work/run"
printf 'stage_args:\n  - stage_id: 0\n    gpu_memory_utilization: 0.24\n  - stage_id: 1\n    gpu_memory_utilization: 0.34\n' \
  > "$deploy/indextts2_5_streaming_index2_aligned.yaml"
printf 'async_chunk: false\nstage_args:\n  - stage_id: 0\n    gpu_memory_utilization: 0.4\n  - stage_id: 1\n    gpu_memory_utilization: 0.4\n' \
  > "$deploy/indextts2_5_quality_segment.yaml"
# The fake python prints the deploy file that it gets after --deploy-config.
cat > "$work/env/bin/python" <<'PY'
#!/usr/bin/env bash
while [[ $# -gt 0 && $1 != --deploy-config ]]; do shift; done
cat "$2"
PY
chmod +x "$work/env/bin/python"
run() { XDG_RUNTIME_DIR=$work/run bash "$script" "$@"; }
args=("$work/platform" "$work/env/bin/python" "$work/model" 18999)
ok() { echo "ok: $1"; }

out=$(run "${args[@]}")
[[ $out != *async_chunk* && $out == *"utilization: 0.36"* && $out == *"utilization: 0.50"* ]] || { echo "$out"; exit 1; }
ok "without --profile: the streaming deploy file, with the shares 0.36 and 0.50"

out=$(run --profile quality-segment "${args[@]}")
[[ $out == *"async_chunk: false"* ]] || { echo "$out"; exit 1; }
[[ $(grep --only-matching -E 'utilization: [0-9.]+' <<<"$out" | tr '\n' ' ') == "utilization: 0.36 utilization: 0.50 " ]] || { echo "$out"; exit 1; }
ok "--profile quality-segment: its deploy file; stage 0 and stage 1 get their own share, by order"

out=$(STAGE0_GPU=0.3 STAGE1_GPU=0.4 run --profile streaming "${args[@]}")
[[ $(grep --only-matching -E 'utilization: [0-9.]+' <<<"$out" | tr '\n' ' ') == "utilization: 0.3 utilization: 0.4 " ]] || { echo "$out"; exit 1; }
ok "STAGE0_GPU and STAGE1_GPU change the shares"

if run --profile fast "${args[@]}" 2>"$work/err"; then echo "an unknown profile did not stop the script"; exit 1; fi
grep --quiet "unknown profile" "$work/err" || { cat "$work/err"; exit 1; }
ok "an unknown profile stops the script"

printf 'stage_args:\n  - stage_id: 0\n    gpu_memory_utilization: 0.3\n  - stage_id: 1\n    gpu_memory_utilization: 0.34\n' \
  > "$deploy/indextts2_5_streaming_index2_aligned.yaml"
if run "${args[@]}" 2>"$work/err"; then echo "a deploy file with other shares did not stop the script"; exit 1; fi
grep --quiet "GPU memory shares" "$work/err" || { cat "$work/err"; exit 1; }
ok "a deploy file whose shares changed (0.3, not 0.24) stops the script before the server"

printf 'stage_args:\n  - stage_id: 0\n    gpu_memory_utilization: 0.24\n' > "$deploy/indextts2_5_streaming_index2_aligned.yaml"
if run "${args[@]}" 2>"$work/err"; then echo "a deploy file with one share did not stop the script"; exit 1; fi
grep --quiet "GPU memory shares" "$work/err" || { cat "$work/err"; exit 1; }
ok "a deploy file without exactly two shares stops the script before the server"
