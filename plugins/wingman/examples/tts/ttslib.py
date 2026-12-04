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


# A sentence ends at 。！？；!?; or a newline, or at . followed by white space (so "v1.2" stays whole).
_END = re.compile(r"(?<=[。！？；!?;])|(?<=\.)(?=\s)|\n")


def split_sentences(text):
    """Cuts text into sentences, for an engine that gives no audio before the whole text is done."""
    return [s.strip() for s in _END.split(text) if s.strip()]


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
