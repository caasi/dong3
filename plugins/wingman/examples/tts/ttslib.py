"""The engine-independent helpers of the example TTS server (tts.py). numpy only, so that the Python
environment of every engine can import it."""
import importlib.util
import os
import re

import numpy as np

RATE = 24000  # the rate of the /audio stream in the contract (references/backends.md)


class EngineLost(Exception):
    """An engine raises this when it cannot work any more, for example when the server behind it is gone.
    tts.py then ends with exit code 1: the contract asks a backend that cannot work to end, so that the
    wingman daemon starts it again. Any other exception stops only the piece
    that raised it: one sentence for an engine that does not stream, the whole text for one that streams."""


class Resampler:
    """Converts one utterance from src Hz to RATE, block by block.

    A low-pass filter (windowed sinc) removes what the lower rate cannot carry, then linear interpolation
    picks the output samples. The filter history and the time of the next output sample carry over from
    block to block, so the result does not depend on how the engine cuts its blocks.
    """

    TAPS = 63

    def __init__(self, src):
        self.src, self.step = src, src / RATE
        if src == RATE:
            return
        n = np.arange(self.TAPS) - (self.TAPS - 1) / 2
        cut = 0.45 * min(src, RATE) / src  # cycles per input sample; 0.45, not 0.5, leaves room for the window
        h = 2 * cut * np.sinc(2 * cut * n) * np.blackman(self.TAPS)
        self.h = (h / h.sum()).astype(np.float32)
        self.hist = np.zeros(self.TAPS - 1, np.float32)
        # The filter is causal: filtered sample j holds the input of time j - delay. Output sample m is
        # filtered sample m * step + delay.
        self.delay = (self.TAPS - 1) / 2
        self.j = self.delay  # the filtered sample of the next output
        self.seen = 0        # input samples so far
        self.emitted = 0     # output samples so far
        self.last = None     # the last filtered sample, to interpolate across two blocks

    def process(self, x):
        x = np.asarray(x, np.float32).reshape(-1)
        if self.src == RATE or len(x) == 0:
            return x
        buf = np.concatenate([self.hist, x])
        y = np.convolve(buf, self.h, mode="valid")  # filtered samples seen .. seen + len(x) - 1
        self.hist = buf[len(buf) - (self.TAPS - 1):]
        first = self.seen
        self.seen += len(x)
        if self.last is not None:
            y, first = np.concatenate([[self.last], y]), first - 1
        self.last = y[-1]
        hi = self.seen - 1
        if hi < self.j:
            return np.zeros(0, np.float32)
        k = int(np.floor((hi - self.j) / self.step)) + 1
        js = self.j + self.step * np.arange(k)
        self.j += self.step * k
        self.emitted += k
        return np.interp(js - first, np.arange(len(y)), y).astype(np.float32)

    def flush(self):
        """The end of the utterance: the output samples that the filter still holds."""
        if self.src == RATE or self.seen == 0:
            return np.zeros(0, np.float32)
        want = int(np.floor((self.seen - 1) / self.step)) + 1  # output samples up to the last input sample
        out = self.process(np.zeros(int(np.ceil(self.delay)) + 1, np.float32))
        return out[:max(0, want - (self.emitted - len(out)))]


# The length of a request to a server that loses the end of a long text: the rules of server/speech.mjs (requests()).
# A Chinese, Japanese or Korean character is 1 unit, another run of letters and digits is 2 units.
BUDGET, SHORT, LIMIT = 80, 16, 100
_CJK = "\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af"
_UNIT = re.compile(f"[{_CJK}]|[^\\W_{_CJK}]+")
_ONE = re.compile(f"[{_CJK}]$")
PAUSE_S = 0.5  # between two requests of one text: a server gives almost no silence at the ends of a request
_SAYS = re.compile(r"[^\W_]")  # a letter or a digit
_SPACE = re.compile(r"\s")
_ENDS, _CLOSERS = "。！？；!?;", "\"'”’」』）)]】》〉»"


def _spans(text):
    """[start, end] of each sentence in text. A sentence ends at 。！？；!?; or a newline, or at . followed by white
    space (so "v1.2" stays whole). The closing quotes and brackets directly after such a mark belong to the sentence.
    A piece with no letter and no digit ("!" of "?!", a closing quote at the end of a
    line, "...") joins the piece before it, or the piece after it when it is the first: an engine makes a sound for
    such a piece. A text with no letter and no digit gives no sentence. The same rules are in server/speech.mjs."""
    raw, start = [], 0
    for i, c in enumerate(text):
        if c == "\n":
            raw.append((start, i))
            start = i + 1
        elif c in _ENDS or c == ".":
            j = i + 1
            while j < len(text) and text[j] in _CLOSERS:
                j += 1
            if j > start and (c != "." or (j < len(text) and _SPACE.match(text[j]))):
                raw.append((start, j))
                start = j
    raw.append((start, len(text)))
    out, lead = [], -1
    for a, b in raw:
        while a < b and _SPACE.match(text[a]):
            a += 1
        while b > a and _SPACE.match(text[b - 1]):
            b -= 1
        if a == b:
            continue
        if _SAYS.search(text, a, b):
            out.append([a if lead < 0 else lead, b])
            lead = -1
        elif out:
            out[-1][1] = b
        elif lead < 0:
            lead = a
    return out


def split_sentences(text):
    """Cuts text into sentences, for an engine that gives no audio before the whole text is done."""
    return [text[a:b] for a, b in _spans(text)]


def pack_requests(text):
    """Cuts text into as few requests as its length permits, for a server that loses the end of a long text and
    says a short text slowly. Sentences fill a request up to BUDGET units. A request of less than SHORT units then
    joins a neighbour, when the two have at most LIMIT units. One sentence that is longer is a request of its own.
    A request is a part of text as it is, so a text of one request goes to the server with no change."""
    packed = []  # [start, end, units]
    for a, b in _spans(text):
        n = sum(1 if _ONE.match(u) else 2 for u in _UNIT.findall(text, a, b))
        if packed and packed[-1][2] + n <= BUDGET:
            packed[-1][1] = b
            packed[-1][2] += n
        else:
            packed.append([a, b, n])
    out = []
    for i, r in enumerate(packed):
        after = packed[i + 1] if i + 1 < len(packed) else None
        if r[2] < SHORT and out and out[-1][2] + r[2] <= LIMIT:
            out[-1][1] = r[1]
            out[-1][2] += r[2]
        elif r[2] < SHORT and after and after[2] + r[2] <= LIMIT:
            after[0] = r[0]
            after[2] += r[2]
        else:
            out.append(r)
    return [text[a:b] for a, b, _ in out]


def load_engine(name):
    """An engine is a module with a class Engine; see references/backends.md. The name of a file in
    engines/, or a path to a .py file."""
    path = name if name.endswith(".py") else os.path.join(os.path.dirname(os.path.abspath(__file__)), "engines", f"{name}.py")
    if not os.path.isfile(path):
        raise SystemExit(f"no TTS engine {name!r}: {path} does not exist")
    spec = importlib.util.spec_from_file_location(f"wingman_tts_engine_{os.path.basename(path)[:-3]}", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod.Engine
