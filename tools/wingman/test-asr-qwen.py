"""Checks the parts of backends/asr_qwen.py that need no model: the join of the chunk texts.
qwen-asr, vLLM, numpy and soundfile are replaced with empty modules, so the test runs with any python3.
Usage: python3 -I tools/wingman/test-asr-qwen.py
"""
import importlib.util
import pathlib
import sys
import types

for name in ["numpy", "soundfile", "qwen_asr", "qwen_asr.inference", "qwen_asr.inference.utils"]:
    sys.modules[name] = types.ModuleType(name)
sys.modules["qwen_asr"].Qwen3ASRModel = None
sys.modules["qwen_asr.inference.utils"].split_audio_into_chunks = None
path = pathlib.Path(__file__).resolve().parents[2] / "plugins/wingman/backends/asr_qwen.py"
spec = importlib.util.spec_from_file_location("asr_qwen", path)
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

# qwen-asr strips the text of each chunk, so the join must put back the space between two English words.
cases = [
    (["Please open the", "settings page."], "Please open the settings page."),
    (["The page is open.", "Next step"], "The page is open. Next step"),
    (["Version 2", "3 is out"], "Version 2 3 is out"),
    (["請打開", "設定頁面。"], "請打開設定頁面。"),
    (["打開 repo", "的設定"], "打開 repo的設定"),
    (["完成。", "Next"], "完成。Next"),
    (["He said (go)", "Then left"], "He said (go) Then left"),
    (['He said "go"', "Then"], 'He said "go" Then'),
    (["one ", "two"], "one two"),
    (["one", "", "two"], "one two"),
    (["only"], "only"),
]
for parts, want in cases:
    got = m.joined(parts)
    assert got == want, f"{parts}: {got!r}, not {want!r}"
print(f"ok: joined() puts a space only after ASCII text and before an English word ({len(cases)} cases)")
