#!/usr/bin/env python3
"""Checks drop_stray_tail of the BlueMagpie engine (plugins/wingman/examples/tts/engines/bluemagpie.py)
without the model: which sound at the end of the audio it drops, and that the size of the blocks does
not change the result. The engine module imports BlueMagpie only inside Engine, so numpy is enough.
Usage: python3 -I tools/wingman/test-bluemagpie-tail.py   (needs numpy)
"""
import importlib.util
import os

import numpy as np

REPO = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../.."))
spec = importlib.util.spec_from_file_location(
    "bluemagpie_engine", os.path.join(REPO, "plugins/wingman/examples/tts/engines/bluemagpie.py"))
engine = importlib.util.module_from_spec(spec)
spec.loader.exec_module(engine)

RATE = 48000


def ok(what):
    print(f"ok: {what}", flush=True)


def tone(seconds):
    return (0.3 * np.sin(2 * np.pi * 220 * np.arange(int(RATE * seconds)) / RATE)).astype(np.float32)


def silence(seconds):
    return np.zeros(int(RATE * seconds), np.float32)


def run(audio, block):
    blocks = [audio[i:i + block] for i in range(0, len(audio), block)]
    out = list(engine.drop_stray_tail(iter(blocks), RATE))
    return np.concatenate(out) if out else np.zeros(0, np.float32)


def dropped(audio):
    """Seconds that drop_stray_tail removes. The result must be the same for every block size."""
    results = [run(audio, block) for block in (len(audio), 4800, 333)]
    for r in results[1:]:
        assert np.array_equal(r, results[0]), "the block size changed the result"
    return round((len(audio) - len(results[0])) / RATE, 3)


speech = tone(1.0)

d = dropped(np.concatenate([speech, silence(0.2), tone(0.1)]))
assert d == 0.1, d
ok("a short sound after a pause, cut by the end of the audio, is dropped")

d = dropped(np.concatenate([speech, silence(0.2), tone(0.25), silence(0.03)]))
assert d == 0, d
ok("a short word after a pause is kept when silence follows it")

d = dropped(np.concatenate([speech, silence(0.2), tone(0.5)]))
assert d == 0, d
ok("a sound longer than 0.3 s at the end is kept")

d = dropped(np.concatenate([speech, tone(0.1)]))
assert d == 0, d
ok("a sound at the end with no pause before it is kept")

d = dropped(np.concatenate([speech, silence(0.2), tone(0.1), silence(0.2), speech]))
assert d == 0, d
ok("a short sound after a pause in the middle of the audio is kept")

# The known limit (backends.md, bluemagpie): a real last word of 0.3 s or less, after a pause, with no
# 10 to 20 ms of silence after it (one whole 10 ms step), is dropped too. A change to the filter that keeps
# it must change this check.
d = dropped(np.concatenate([speech, silence(0.2), tone(0.25)]))
assert d == 0.25, d
ok("known limit: a short last word after a pause, with no silence after it, is dropped")
