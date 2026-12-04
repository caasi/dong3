"""A fake TTS engine for tools/wingman/test-tts.py: a 440 Hz tone, --per-char seconds for each character
that is not punctuation, at --rate Hz. It does not stream, and each call takes 0.2 s. Each call writes its
text (and the speed, when it is not 1) as one line to --log."""
import argparse
import time

import numpy as np


class Engine:
    streams = False

    def __init__(self, argv, convert):
        ap = argparse.ArgumentParser(prog="fake-tts-engine")
        ap.add_argument("--rate", type=int, required=True)
        ap.add_argument("--per-char", type=float, required=True)
        ap.add_argument("--log", required=True)
        a = ap.parse_args(argv)
        self.rate, self.per_char, self.log = a.rate, a.per_char, a.log

    def say(self, text, speed):
        with open(self.log, "a") as f:
            f.write(text + ("" if speed == 1.0 else f" speed={speed}") + "\n")
        time.sleep(0.2)
        n = round(self.rate * self.per_char * sum(c.isalnum() for c in text))
        yield (0.5 * np.sin(2 * np.pi * 440 * np.arange(n) / self.rate)).astype(np.float32)
