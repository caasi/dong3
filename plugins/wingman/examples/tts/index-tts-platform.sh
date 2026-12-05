#!/usr/bin/env bash
# Example: start the IndexTTS-2.5 server of index-tts-platform
# (https://github.com/yangohuang/index-tts-platform), the way that it was measured with wingman.
# wingman talks to it directly (tts.api "openai"), or through tts.py --engine openai-speech (references/backends.md).
#
# This does what `ttsctl.py start 2.5` of the platform does, with two changes:
# - `ttsctl.py` asks for a config.json in the model directory. The official IndexTTS-2.5 package has none,
#   and vLLM-Omni loads the package without it.
# - The GPU memory shares of the platform's deploy files are for a 24 GB GPU. On a 16 GB GPU, stage 0 of the
#   streaming profile had no memory left for its KV cache. The defaults below replace the shares of both
#   profiles. For streaming, they give the same sizes in GB on a 16 GB GPU.
set -euo pipefail

# An option, not a variable: a tts.command of wingman cannot use env (references/backends.md).
profile=streaming
if [[ ${1:-} == --profile ]]; then
  profile=${2:-}
  shift 2 || shift
fi
case $profile in
  # The shares of stage 0 and stage 1 in the deploy file, as the platform gives them.
  streaming) deploy_name=indextts2_5_streaming_index2_aligned.yaml platform_shares='0.24 0.34' ;;
  quality-segment) deploy_name=indextts2_5_quality_segment.yaml platform_shares='0.4 0.4' ;;
  *) echo "index-tts-platform.sh: unknown profile '$profile': give streaming or quality-segment" >&2; exit 2 ;;
esac

if [[ $# -lt 3 ]]; then
  cat >&2 <<'USAGE'
usage: index-tts-platform.sh [--profile streaming|quality-segment] <platform checkout> <python of its 2.5 environment>
                             <IndexTTS-2.5 model directory> [port] [CUDA toolkit]
  --profile: streaming (the default) sends audio while it decodes a sentence again and again; it can sound
    hollow between words. quality-segment decodes each sentence once: no such noise, but later first audio.
  port: default 18251
  CUDA toolkit: as CUDA_HOME below. An argument, so that a tts.command of wingman can give it without env.
  STAGE0_GPU, STAGE1_GPU: fractions of the GPU memory for the two stages (default 0.36 and 0.50;
  the platform uses 0.24 and 0.34 for streaming and 0.4 and 0.4 for quality-segment, on 24 GB)
  CUDA_HOME: the CUDA toolkit to use, if the default one does not match the PyTorch build
USAGE
  exit 2
fi

platform=$(realpath "$1")
# --no-symlinks: the python of a venv is a link to the system python, and vllm is beside the link.
python=$(realpath --no-symlinks "$2")
model=$(realpath "$3")
port=${4:-18251}
CUDA_HOME=${5:-${CUDA_HOME:-}}
if [[ -n $CUDA_HOME ]]; then export CUDA_HOME; fi
omni=$platform/sources/index-tts-2.5-vllm-omni
source_deploy=$omni/vllm_omni/deploy/$deploy_name
# A directory of this user only: another user cannot replace the file before vLLM reads it.
deploy_dir=${XDG_RUNTIME_DIR:-$HOME/.cache}
mkdir -p "$deploy_dir"
deploy=$deploy_dir/index-tts-platform-$port.yaml

# A new version of the platform can change the shares of the deploy file. Then the defaults are possibly wrong.
shares=$(grep --only-matching -E "^ *gpu_memory_utilization: [0-9.]+$" "$source_deploy" | grep --only-matching -E "[0-9.]+$" | paste --serial --delimiters=' ' || true)
if [[ $shares != "$platform_shares" ]]; then
  echo "index-tts-platform.sh: $source_deploy does not have the expected GPU memory shares ($platform_shares; it has: $shares)" >&2
  exit 1
fi
# The shares are replaced by their order, stage 0 then stage 1: the quality-segment file gives both 0.4.
awk -v s0="${STAGE0_GPU:-0.36}" -v s1="${STAGE1_GPU:-0.50}" \
  '/^ *gpu_memory_utilization: [0-9.]+$/ { n++; sub(/[0-9.]+$/, n == 1 ? s0 : s1) } { print }' \
  "$source_deploy" > "$deploy"

export PYTHONPATH=$omni:$platform/sources/index-tts-2.5-native
export PYTHONUNBUFFERED=1 HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1
export VLLM_WORKER_MULTIPROC_METHOD=spawn INDEX_TTS_VERSION=2.5
PATH=$(dirname "$python")${CUDA_HOME:+:$CUDA_HOME/bin}:$PATH
export PATH

cd "$omni"
"$python" "$(dirname "$python")/vllm" serve "$model" --host 127.0.0.1 --port "$port" \
  --omni --trust-remote-code --deploy-config "$deploy"
