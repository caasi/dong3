#!/usr/bin/env python3
"""Checks the logic of the reference speaker-check backend (plugins/wingman/backends/speaker.py)
without a model, with made-up embeddings:
- which utterances can become part of a voiceprint (text, no repeat loop, length);
- the enrollment: every utterance passes until 8 candidates exist; then a random outlier among them
  never enters the voiceprint (a seeded random property, 300 cases);
- the check: the owner passes, another voice is dropped, push-to-talk always passes;
- a new voiceprint comes only from push-to-talk utterances that score low, never from automatic cuts;
- the store: owner-only file, read again at start, deleted by reset; at most 4 voiceprints.
Usage: python3 -I tools/wingman/test-speaker.py   (needs numpy)
"""
import importlib.util
import os
import stat
import tempfile

import numpy as np

REPO = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../.."))
spec = importlib.util.spec_from_file_location("speaker", os.path.join(REPO, "plugins/wingman/backends/speaker.py"))
sp = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sp)

DIM = 192
rng = np.random.default_rng(120)


def unit(v):
    return v / np.linalg.norm(v)


def voice(rng=rng):
    return unit(rng.normal(size=DIM))


def near(center, spread=0.6, rng=rng):
    """An utterance of the voice `center`: in these dimensions the score against it is about 0.85."""
    return unit(center + spread * unit(rng.normal(size=DIM)))


TEXT, LONG = "今天天氣很好", 2.0
tmp = tempfile.mkdtemp()
store = lambda name: os.path.join(tmp, name)

# --- candidates
assert sp.candidate(TEXT, LONG)
assert not sp.candidate("", LONG), "no text: the ASR heard nothing"
assert not sp.candidate("   ", LONG)
assert not sp.candidate(TEXT, 1.5), "too short"
assert not sp.candidate("嘟" * 30, LONG), "a repeat loop of one character"
assert not sp.candidate("咖啡" * 6, LONG), "a repeat loop of two characters"
assert sp.candidate("好好好", LONG), "a short repeat is speech"
print("ok: candidates need text, no repeat loop, and more than 1.5 s")

# --- the gate: a web page in a browser on this machine must not reach the backend
assert sp.allowed({"X-Wingman-Speaker": "1"})
assert not sp.allowed({}), "a request with no header is refused"
assert not sp.allowed({"X-Wingman-Speaker": "0"})
print("ok: only a request with the X-Wingman-Speaker header is served")

# --- the enrollment
owner = voice()
v = sp.Voiceprints(store("a.json"), 0.35)
for i in range(sp.POOL - 1):
    r = v.check(near(owner), TEXT, LONG, False)
    assert r == {"accept": True, "score": None, "state": "enrolling"}, r
for _ in range(5):  # not candidates: they do not fill the pool
    v.check(voice(), "", LONG, False)
    v.check(voice(), TEXT, 1.0, False)
assert not v.prints and len(v.pool) == sp.POOL - 1
v.check(near(owner), TEXT, LONG, False)
assert len(v.prints) == 1 and not v.pool, "8 candidates make one voiceprint"
print("ok: everything passes while enrolling; 8 candidates make the voiceprint")

# Property: an outlier among the 8 candidates never enters the voiceprint, wherever it is.
for seed in range(300):
    g = np.random.default_rng(seed)
    o = voice(g)
    pool = [(near(o, rng=g), False) for _ in range(sp.POOL - 1)]
    out = voice(g)
    pool.insert(int(g.integers(0, sp.POOL)), (out, False))
    kept = sp.choose(pool)
    assert len(kept) == sp.KEEP
    assert not any(k is out for k in kept), f"seed {seed}: the outlier was kept"
print("ok: an outlier among the candidates is never kept (300 cases)")

# Push-to-talk candidates are kept first.
o = voice()
pool = [(near(o), False) for _ in range(sp.POOL - 1)] + [(near(o, spread=2.0), True)]
assert any(k is pool[-1][0] for k in sp.choose(pool)), "a push-to-talk candidate is kept"
print("ok: push-to-talk candidates are kept first")

# --- the check
r = v.check(near(owner), TEXT, LONG, False)
assert r["accept"] and r["state"] == "checking" and r["score"] >= 0.35, r
other = voice()
r = v.check(near(other), TEXT, LONG, False)
assert not r["accept"] and r["score"] < 0.35, r
r = v.check(near(other), TEXT, LONG, True)
assert r["accept"], "push-to-talk always passes: the owner pressed the key"
print("ok: the owner passes, another voice is dropped, push-to-talk passes")

# --- a new voiceprint: only from push-to-talk that scores low
v = sp.Voiceprints(store("b.json"), 0.35)
for _ in range(sp.POOL):
    v.check(near(owner), TEXT, LONG, False)
mic2 = voice()  # the owner through another microphone: far from the first voiceprint
for _ in range(10):
    assert not v.check(near(mic2), TEXT, LONG, False)["accept"]
assert len(v.prints) == 1, "automatic cuts never start a voiceprint"
for _ in range(sp.NEW_FROM_PTT - 1):
    v.check(near(mic2), TEXT, LONG, True)
v.check(near(mic2), "嘟" * 30, LONG, True)  # not a candidate: does not count
assert len(v.prints) == 1
v.check(near(mic2), TEXT, LONG, True)
assert len(v.prints) == 2, "3 push-to-talk candidates that score low make a new voiceprint"
assert v.check(near(mic2), TEXT, LONG, False)["accept"], "the new microphone passes now"
assert v.check(near(owner), TEXT, LONG, False)["accept"], "the first one still passes"
# A push-to-talk utterance that passes but fits badly (between the threshold and FIT) counts too;
# one that fits well does not.
v = sp.Voiceprints(store("d.json"), 0.35)
for _ in range(sp.POOL):
    v.check(near(owner), TEXT, LONG, False)
def half(target=0.42):  # a score of `target` against the voiceprint
    p = v.prints[0]
    r = voice()
    r = unit(r - (r @ p) * p)
    return target * p + np.sqrt(1 - target ** 2) * r
s = v.check(half(), TEXT, LONG, False)["score"]
assert 0.35 <= s < sp.FIT, s
for _ in range(sp.NEW_FROM_PTT):
    assert v.check(half(), TEXT, LONG, True)["accept"]
assert len(v.prints) == 2, "push-to-talk that passes but fits badly makes a new voiceprint"
for _ in range(sp.NEW_FROM_PTT):
    v.check(near(owner), TEXT, LONG, True)
assert len(v.prints) == 2, "push-to-talk that fits well makes none"
# Only 3 bad fits in a row count: a push-to-talk utterance that fits well empties the pool, so bad fits
# from different hours, microphones or noise do not add up to one voiceprint.
v = sp.Voiceprints(store("e.json"), 0.35)
for _ in range(sp.POOL):
    v.check(near(owner), TEXT, LONG, False)
far = voice()
for _ in range(sp.NEW_FROM_PTT - 1):
    v.check(near(far), TEXT, LONG, True)
v.check(near(owner), TEXT, LONG, True)  # fits well
v.check(near(far), TEXT, LONG, True)
assert len(v.prints) == 1, "a good fit in between empties the pool"
for _ in range(sp.NEW_FROM_PTT - 1):
    v.check(near(far), TEXT, LONG, True)
assert len(v.prints) == 2
print("ok: a new voiceprint comes only from push-to-talk that fits badly, 3 in a row")

# --- the store
mode = stat.S_IMODE(os.stat(store("b.json")).st_mode)
assert mode == 0o600, oct(mode)
again = sp.Voiceprints(store("b.json"), 0.35)
assert len(again.prints) == 2 and again.check(near(mic2), TEXT, LONG, False)["accept"]
again.reset()
assert not os.path.exists(store("b.json")) and not again.prints
assert again.check(near(other), TEXT, LONG, False)["state"] == "enrolling"
print("ok: the store is owner only, read again at start, and deleted by reset")

v = sp.Voiceprints(store("c.json"), 0.35)
for _ in range(sp.POOL):
    v.check(near(owner), TEXT, LONG, False)
for _ in range(sp.MAX_VOICEPRINTS):
    m = voice()
    for _ in range(sp.NEW_FROM_PTT):
        v.check(near(m), TEXT, LONG, True)
assert len(v.prints) == sp.MAX_VOICEPRINTS
assert not v.check(near(owner), TEXT, LONG, False)["accept"], "the voiceprint used least recently went"
print(f"ok: at most {sp.MAX_VOICEPRINTS} voiceprints")


# The time of the last match survives a restart: else the first voiceprint goes first after each start.
v = sp.Voiceprints(store("f.json"), 0.35)
for _ in range(sp.POOL):
    v.check(near(owner), TEXT, LONG, False)
mic2 = voice()
for _ in range(sp.NEW_FROM_PTT):
    v.check(near(mic2), TEXT, LONG, True)
v.check(near(owner), TEXT, LONG, False)  # the owner's first voiceprint matched last
v = sp.Voiceprints(store("f.json"), 0.35)  # a restart
for _ in range(sp.MAX_VOICEPRINTS - 1):
    m = voice()
    for _ in range(sp.NEW_FROM_PTT):
        v.check(near(m), TEXT, LONG, True)
assert v.check(near(owner), TEXT, LONG, False)["accept"], "the voiceprint that matched last stays after a restart"
assert not v.check(near(mic2), TEXT, LONG, False)["accept"], "the one that matched least recently went"
print("ok: the time of the last match is kept in the store")
