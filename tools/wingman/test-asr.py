"""Checks the parts of backends/asr.py that need no model: the parse of the glossary header, the prompt cap, and that
the handler gives prompt_ids to the pipeline. torch, transformers and soundfile are replaced with stubs,
so the test runs with any python3.
Usage: python3 -I tools/wingman/test-asr.py
"""
import importlib.util
import io
import json
import pathlib
import sys
import types
from urllib.parse import quote

for name in ["torch", "transformers", "soundfile"]:
    sys.modules[name] = types.ModuleType(name)
sys.modules["torch"].float16 = sys.modules["torch"].float32 = None
for cls in ["AutomaticSpeechRecognitionPipeline", "WhisperForConditionalGeneration", "WhisperProcessor"]:
    setattr(sys.modules["transformers"], cls, None)
path = pathlib.Path(__file__).resolve().parents[2] / "plugins/wingman/backends/asr.py"
spec = importlib.util.spec_from_file_location("asr", path)
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

terms = ["wingman", "台北鼓動", "/wingman:start"]
cases = [
    (quote(json.dumps(terms)), terms),
    (quote(json.dumps(terms, ensure_ascii=False)), terms),
    (quote("[]"), []),
    (None, []),
    ("", []),
    (quote(json.dumps(["a", "  ", "b"])), ["a", "b"]),
    ("%7Bnot json", []),
    (quote('{"a": 1}'), []),
    (quote("[1, 2]"), []),
]
for header, want in cases:
    got = m.glossary(header)
    assert got == want, f"{header!r}: {got!r}, not {want!r}"
print(f"ok: glossary() reads the header; a header that does not parse gives no terms ({len(cases)} cases)")


class Ids(list):
    """A prompt: one id for the start token, and one id for each character of the text (the cap counts these)."""
    def to(self, device):
        self.device = device
        return self


class Processor:
    def get_prompt_ids(self, text, return_tensors):
        assert return_tensors == "pt"
        return Ids(range(1 + len(text)))


proc = Processor()
words = ["wingman", "quiver", "x"]
for cap, want_len in [(100, 19), (19, 19), (18, 16), (16, 16), (15, 8), (8, 8), (7, None), (1, None), (0, None)]:
    got = m.prompt_ids(proc, words, cap, "cuda")
    assert (None if got is None else len(got)) == want_len, f"cap {cap}: {got and len(got)}, not {want_len}"
    if got is not None:
        assert got.device == "cuda", "the prompt goes to the device of the model"
assert m.prompt_ids(proc, [], 90, "cpu") is None, "no terms, no prompt"
print("ok: prompt_ids() keeps the longest prefix of the list that fits the cap; 0 gives no prompt")

seen = []
m.sf = types.SimpleNamespace(read=lambda f, dtype: ([0.0] * 16000, 16000))
m.asr = lambda audio, generate_kwargs, return_timestamps: seen.append(generate_kwargs) or {"text": " hi "}
m.convert, m.processor, m.generate = str, proc, {"task": "transcribe"}


def post(header, cap):
    m.args = types.SimpleNamespace(prompt_tokens=cap, device="cpu")
    h = types.SimpleNamespace(headers={"Content-Length": "4", **({"X-Wingman-Glossary": header} if header else {})},
                              rfile=io.BytesIO(b"RIFF"), wfile=io.BytesIO(), log=[])
    h.send_response = h.send_header = h.end_headers = lambda *a: None
    m.Handler.do_POST(h)
    assert h.wfile.getvalue() == b"hi", h.wfile.getvalue()
    return seen[-1]


assert "prompt_ids" in post(quote(json.dumps(words)), 90) and len(seen[-1]["prompt_ids"]) == 19
assert post(quote(json.dumps(words)), 0) == {"task": "transcribe"}, "--prompt-tokens 0: no prompt"
assert post(None, 90) == {"task": "transcribe"}, "no header: no prompt"
assert post("%7Bnot json", 90) == {"task": "transcribe"}, "a broken header: no prompt, the request runs"
print("ok: the handler gives prompt_ids to the pipeline only for a glossary and a cap above 0")
