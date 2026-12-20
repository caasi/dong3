"""Checks the parts of backends/asr_qwen.py that need no model: the join of the chunk texts.
qwen-asr, vLLM, numpy and soundfile are replaced with empty modules, so the test runs with any python3.
Usage: python3 -I tools/wingman/test-asr-qwen.py
"""
import importlib.util
import json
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

from urllib.parse import quote

list_ = ["wingman", "台北鼓動", "/wingman:start"]
glossary_cases = [
    (quote(json.dumps(list_)), list_),
    (quote(json.dumps(list_, ensure_ascii=False)), list_),
    (quote("[]"), []),
    (None, []),
    ("", []),
    (quote(json.dumps(["a", " ", "b"])), ["a", "b"]),
    ("%7Bnot json", []),
    (quote('{"a": 1}'), []),
    (quote("[1, 2]"), []),
]
for header, want in glossary_cases:
    got = m.glossary(header)
    assert got == want, f"{header!r}: {got!r}, not {want!r}"
print(f"ok: glossary() reads the header; a header that does not parse gives no terms ({len(glossary_cases)} cases)")


class Recorder:
    """Stands in for the model: keeps the arguments of each call."""
    def __init__(self):
        self.calls = []

    def transcribe(self, **kw):
        self.calls.append(("transcribe", kw))
        return [types.SimpleNamespace(text="text")]

    def init_streaming_state(self, **kw):
        self.calls.append(("init", kw))
        return types.SimpleNamespace(text="partial")

    def streaming_transcribe(self, audio, state):
        self.calls.append(("stream", None))


m.sf = types.SimpleNamespace(read=lambda f, dtype: ([0.0] * 100, 16000))
m.pcm = lambda raw: raw
m.args = types.SimpleNamespace(language="Chinese", chunk_sec=1.0)
m.asr = Recorder()
m.whole(b"", ["wingman", "quiver"])
assert m.asr.calls[-1][1]["context"] == "wingman, quiver", m.asr.calls[-1]
m.whole(b"")
assert m.asr.calls[-1][1]["context"] == "", "no terms: an empty context"
m.step("stream", "s1", b"x", ["wingman", "台北鼓動"])
m.step("stream", "s1", b"x", ["other"])
inits = [kw for what, kw in m.asr.calls if what == "init"]
assert len(inits) == 1, inits
assert inits[0]["context"] == "wingman, 台北鼓動" and inits[0]["language"] == "Chinese", inits[0]
print("ok: whole() gives the context to transcribe(); step() gives it to init_streaming_state() where it makes the state")
