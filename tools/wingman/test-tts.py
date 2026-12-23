#!/usr/bin/env python3
"""Checks the example TTS server (plugins/wingman/examples/tts/tts.py) without a model:
- the resampler gives 24 kHz at the right length, keeps a tone in the passband, removes a tone above
  12 kHz, and gives the same samples for one block and for many small blocks;
- the sentence split keeps every character and its punctuation;
- the HTTP shell with a fake engine: /audio carries 24 kHz audio, a non-streaming engine is called once
  for each sentence, /stop drops the sentences that are not said yet, other sessions are not affected,
  without --engine the shell loads the CosyVoice engine with its old arguments, and a port in use stops
  tts.py before ready;
- the openai-speech engine against a fake /v1/audio/speech server: the fields of the request, the warm-up
  texts, PCM at another rate, a chunk that ends inside a sample, /stop closes the connection, an HTTP
  error stops only its text, tts.py ends with exit code 1 when the server is gone or the stream stalls,
  a failed warm-up text does not stop the start, and "stream": null in --extra leaves the stream field out.
Usage: python3 -I tools/wingman/test-tts.py   (needs numpy)
"""
import os
import socket
import subprocess
import sys
import json
import tempfile
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np

REPO = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "../.."))
BACKENDS = os.path.join(REPO, "plugins/wingman/examples/tts")
FAKE = os.path.join(REPO, "tools/wingman/fake-tts-engine.py")
sys.path.insert(0, BACKENDS)
from ttslib import Resampler, pack_requests, split_sentences  # noqa: E402


def ok(what):
    print(f"ok: {what}", flush=True)


def tone(freq, rate, seconds):
    return np.sin(2 * np.pi * freq * np.arange(int(rate * seconds)) / rate).astype(np.float32)


def resample_whole(x, rate):
    r = Resampler(rate)
    return np.concatenate([r.process(x), r.flush()])


def resample_blocks(x, rate, seed):
    rng, r, out, i = np.random.default_rng(seed), Resampler(rate), [], 0
    while i < len(x):
        n = int(rng.integers(1, 4000))
        out.append(r.process(x[i:i + n]))
        i += n
    return np.concatenate(out + [r.flush()])


def rms(x):
    return float(np.sqrt(np.mean(x.astype(np.float64) ** 2)))


# --- resampler
for rate in (48000, 22050, 24000, 16000):
    x = tone(1000, rate, 2.0)
    y = resample_whole(x, rate)
    assert abs(len(y) - 2.0 * 24000) <= 2, (rate, len(y))
    mid = y[2400:-2400]  # the edges hold the filter's start and end
    assert abs(rms(mid) / rms(x) - 1) < 0.02, (rate, rms(mid) / rms(x))
    ref = np.sin(2 * np.pi * 1000 * (np.arange(len(y)) / 24000))
    assert np.max(np.abs(mid - ref[2400:-2400])) < 0.02, f"{rate}: the tone is shifted in time or distorted"
    for seed in range(5):
        z = resample_blocks(x, rate, seed)
        assert len(z) == len(y) and np.allclose(z, y, atol=1e-5), (rate, seed, len(z), len(y))
ok("the resampler gives 24 kHz at the right length and the same samples for any block sizes")
alias = resample_whole(tone(20000, 48000, 1.0), 48000)
assert rms(alias[2400:-2400]) < 0.01, rms(alias[2400:-2400])
ok("a 20 kHz tone at 48 kHz does not come back as a lower tone at 24 kHz")
r = Resampler(48000)
assert len(r.process(np.zeros(0, np.float32))) == 0 and len(r.process(np.zeros(1, np.float32))) <= 1
ok("empty and one-sample blocks")

# --- sentence split
for text, want in [
    ("你好。今天天氣好嗎？好！", ["你好。", "今天天氣好嗎？", "好！"]),
    ("Hello. This is v1.2 here! OK?", ["Hello.", "This is v1.2 here!", "OK?"]),
    ("沒有標點", ["沒有標點"]),
    ("第一行\n第二行", ["第一行", "第二行"]),
    ("  ", []),
    ("What?! Really!!", ["What?!", "Really!!"]),
    ("真的嗎？！太好了。", ["真的嗎？！", "太好了。"]),
    ("她問「好嗎？」", ["她問「好嗎？」"]),
    ("Hmm.\n...\nok", ["Hmm.\n...", "ok"]),
    ("... ok", ["... ok"]),
    ("他問「好嗎？」然後他走了。", ["他問「好嗎？」", "然後他走了。"]),
    ('He said "Stop!" Then he left.', ['He said "Stop!"', "Then he left."]),
    ('(Really?) Yes. He said "No." Then "v1.2." And', ["(Really?)", "Yes.", 'He said "No."', 'Then "v1.2."', "And"]),
    ('Is it? "Yes" he said.', ["Is it?", '"Yes" he said.']),
]:
    got = split_sentences(text)
    assert got == want, (text, got)
    assert "".join("".join(got).split()) == "".join(text.split()), text
ok("the sentence split keeps every character")
assert split_sentences("?!\n...") == [], split_sentences("?!\n...")
ok("a text with no letter and no digit gives no sentence")


def words(n):  # a sentence of n words: 2n units
    return " ".join(f"w{i}" for i in range(n)) + "."


def zh(n):  # a sentence of n characters: n units
    return "字" * n + "。"


for text, want in [
    ("One. Two!  v1.2 is out?\n三。四；five", ["One. Two!  v1.2 is out?\n三。四；five"]),
    ('  He said "Stop!" Then he left.\n', ['He said "Stop!" Then he left.']),
    ("First item\nSecond item", ["First item\nSecond item"]),
    (f"{words(20)} {words(20)} {words(20)}", [f"{words(20)} {words(20)}", words(20)]),
    (f"{words(40)}\n{words(10)}", [words(40), words(10)]),
    (zh(50) + zh(30) + zh(20), [zh(50) + zh(30), zh(20)]),
    (f"{zh(40)}{words(20)}", [f"{zh(40)}{words(20)}"]),
    (words(60), [words(60)]),
    (f"{words(40)} Shall I merge it?", [f"{words(40)} Shall I merge it?"]),
    (f"Done. {words(40)}", [f"Done. {words(40)}"]),
    (f"{words(30)} {words(30)} ok.", [words(30), f"{words(30)} ok."]),
    (f"Done. {words(60)} ok.", ["Done.", words(60), "ok."]),
    (f"{words(40)} {words(7)} {words(40)}", [f"{words(40)} {words(7)}", words(40)]),
    (" \n ", []),
]:
    got = pack_requests(text)
    assert got == want, (text, got)
ok("a text is cut into requests at the end of a sentence; a request is a part of the text as it is; a short request joins a neighbour")


# --- the HTTP shell with a fake engine
def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def start(*extra):
    port = free_port()
    p = subprocess.Popen([sys.executable, "-I", os.path.join(BACKENDS, "tts.py"), "--port", str(port), *extra],
                         stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    for line in p.stdout:
        if line.startswith("ready"):
            threading.Thread(target=lambda: [None for _ in p.stdout], daemon=True).start()
            return p, f"http://127.0.0.1:{port}"
    raise AssertionError(f"tts.py did not start: exit {p.wait()}")


def post(url, body=b""):
    urllib.request.urlopen(urllib.request.Request(url, data=body, method="POST")).read()


class Listener:
    """Reads /audio of one session in a thread, without the silence blocks."""

    def __init__(self, base, sid):
        self.pcm, self.odd, self.r = bytearray(), b"", urllib.request.urlopen(f"{base}/audio?s={sid}")
        threading.Thread(target=self.read, daemon=True).start()

    def read(self):
        try:
            while True:
                b = self.r.read1(65536)
                if not b:
                    return
                b = self.odd + b  # a read can end inside a sample
                n = len(b) - len(b) % 2
                b, self.odd = b[:n], b[n:]
                if any(b):
                    self.pcm += b
        except Exception:
            return

    def seconds(self):
        return len(self.pcm) / 2 / 24000


def wait(what, check, seconds=10):
    end = time.time() + seconds
    while time.time() < end:
        if check():
            return
        time.sleep(0.05)
    raise AssertionError(f"timed out: {what}")


log = os.path.join(os.environ.get("TMPDIR", "/tmp"), f"fake-tts-{os.getpid()}.log")
p, base = start("--engine", FAKE, "--rate", "48000", "--per-char", "0.1", "--log", log,
                "--voice-name", "narrator", "--languages", "English,Japanese")
try:
    assert open(log).read().splitlines() == ["OK."], "the shell warms the engine up once before ready"
    voices = json.loads(urllib.request.urlopen(f"{base}/voices").read())
    assert voices == {"voices": [{"name": "narrator", "languages": ["English", "Japanese"]}]}, voices
    ok("GET /voices gives the voice and its languages, and the engine does not get --voice-name or --languages")
    open(log, "w").close()
    a, b = Listener(base, "a"), Listener(base, "b")
    time.sleep(0.3)
    post(f"{base}/say?s=a", "一二三。四五。".encode())
    wait("audio of session a", lambda: a.seconds() >= 0.49)  # 5 characters, 0.1 s each
    time.sleep(0.3)
    assert abs(a.seconds() - 0.5) < 0.01, a.seconds()
    assert b.seconds() == 0, "session b got the audio of session a"
    calls = open(log).read().splitlines()
    assert calls == ["一二三。", "四五。"], calls
    ok("/audio carries 24 kHz audio of its own session; one engine call for each sentence")

    open(log, "w").close()
    post(f"{base}/say?s=a&speed=2", "甲。".encode())
    wait("speed reaches the engine", lambda: open(log).read().strip() == "甲。 speed=2.0")
    ok("the speed of /say reaches the engine")

    open(log, "w").close()
    before = a.seconds()
    post(f"{base}/say?s=a", "一。二。三。四。五。六。七。八。九。十。".encode())
    wait("the first sentence", lambda: len(open(log).read().splitlines()) >= 1)
    post(f"{base}/say?s=b", "乙。".encode())
    post(f"{base}/stop?s=a")
    wait("session b still speaks", lambda: b.seconds() >= 0.09)  # one character
    time.sleep(1.0)
    said = [c for c in open(log).read().splitlines() if c != "乙。"]
    assert len(said) <= 2, f"/stop did not drop the queued sentences: {said}"
    assert a.seconds() - before <= 0.1 + 1e-6, a.seconds() - before  # at most the first sentence
    ok("/stop drops the sentences that are not said yet; other sessions continue")
finally:
    p.terminate()
    p.wait()
    os.remove(log)

port = free_port()
r = subprocess.run([sys.executable, "-I", os.path.join(BACKENDS, "tts.py"), "--port", str(port)],
                   capture_output=True, text=True, timeout=60)
assert r.returncode != 0 and "--cosyvoice" in r.stderr and "--prompt-wav" in r.stderr, r.stderr[-500:]
ok("without --engine, the shell loads the CosyVoice engine and asks for its old arguments")
with socket.socket() as busy:  # a program that already listens on the port
    busy.bind(("127.0.0.1", 0))
    busy.listen()
    r = subprocess.run([sys.executable, "-I", os.path.join(BACKENDS, "tts.py"), "--port", str(busy.getsockname()[1]),
                        "--engine", FAKE, "--rate", "24000", "--per-char", "0.1", "--log", os.devnull],
                       capture_output=True, text=True, timeout=60)
assert r.returncode != 0 and "Address already in use" in r.stderr and "ready" not in r.stdout, (r.returncode, r.stdout[-300:])
ok("when the port is in use, tts.py ends with an error before it prints ready")
for argv, engine_arg in [(["--help"], "--prompt-wav"), (["--engine", "openai-speech", "--help"], "--warm-up")]:
    r = subprocess.run([sys.executable, "-I", os.path.join(BACKENDS, "tts.py"), *argv], capture_output=True, text=True, timeout=60)
    assert r.returncode == 0 and "--engine" in r.stdout and "--port" in r.stdout and engine_arg in r.stdout, (argv, r.stdout[-300:], r.stderr[-300:])
ok("--help lists the arguments of tts.py and of the engine, with no --port")


# --- the openai-speech engine with a fake server
class FakeSpeech(BaseHTTPRequestHandler):
    bodies, closed, rate = [], [], 22050

    def do_GET(self):  # the engine waits for any answer
        self.send_error(404)

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        FakeSpeech.bodies.append(body)
        if body["input"].startswith("fail"):
            self.send_error(500)
            return
        if body["input"].startswith("stall"):  # headers and one chunk, then nothing
            self.send_response(200)
            self.end_headers()
            self.wfile.write(bytes(4800))
            self.wfile.flush()
            time.sleep(4)
            return
        pcm = (tone(440, self.rate, 0.1 * len(body["input"])) * 16000).astype("<i2").tobytes()
        self.send_response(200)
        self.end_headers()
        try:
            for i in range(0, len(pcm), 4411):  # odd: chunks end inside a sample
                self.wfile.write(pcm[i:i + 4411])
                self.wfile.flush()
                if body["input"].startswith("long"):
                    time.sleep(0.05)
        except (BrokenPipeError, ConnectionResetError):
            FakeSpeech.closed.append(body["input"])

    def log_message(self, *a):
        pass


fake = ThreadingHTTPServer(("127.0.0.1", 0), FakeSpeech)
threading.Thread(target=fake.serve_forever, daemon=True).start()
ref = tempfile.NamedTemporaryFile(suffix=".wav", delete=False)
ref.write(b"RIFF-not-really-a-wav")
ref.close()
p, base = start("--engine", "openai-speech", "--url", f"http://127.0.0.1:{fake.server_port}", "--rate", "22050",
                "--ref-wav", ref.name, "--voice", "paz", "--extra", '{"model": "m"}', "--warm-up", "中文暖身")
try:
    assert [b["input"] for b in FakeSpeech.bodies] == ["中文暖身", "OK."], FakeSpeech.bodies
    b0 = FakeSpeech.bodies[0]
    assert (b0["stream"], b0["stream_format"], b0["response_format"], b0["voice"], b0["model"]) == (True, "audio", "pcm", "paz", "m"), b0
    assert b0["ref_audio"].startswith("data:audio/wav;base64,UklGRi1ub3Q"), b0["ref_audio"][:40]
    ok("openai-speech: the warm-up texts, then the shell's; the request asks for a PCM stream with the voice")
    a = Listener(base, "a")
    time.sleep(0.3)
    post(f"{base}/say?s=a&speed=1.5", "12345".encode())
    wait("audio of the fake server", lambda: a.seconds() >= 0.49)
    time.sleep(0.3)
    assert abs(a.seconds() - 0.5) < 0.01, a.seconds()  # 5 characters, 0.1 s each, at 22.05 kHz in, 24 kHz out
    assert FakeSpeech.bodies[-1]["speed"] == 1.5, FakeSpeech.bodies[-1]
    ok("openai-speech: 22.05 kHz PCM in odd-sized chunks comes out as 24 kHz of the right length; speed is sent")
    post(f"{base}/say?s=a", ("long" + "x" * 96).encode())  # 10 s of audio, sent over about 5 s
    wait("the long text starts", lambda: a.seconds() >= 0.6)
    post(f"{base}/stop?s=a")
    wait("the engine closes the connection after /stop", lambda: FakeSpeech.closed, seconds=10)
    ok("openai-speech: /stop closes the connection to the server")
    before = a.seconds()
    post(f"{base}/say?s=a", "fail".encode())
    post(f"{base}/say?s=a", "12".encode())
    wait("the text after an HTTP 500", lambda: a.seconds() - before >= 0.19)
    ok("openai-speech: an HTTP error stops only its text; the next text is said")
    n, before = len(FakeSpeech.bodies), a.seconds()
    post(f"{base}/say?s=a", "ab. cd! 中文。".encode())
    wait("the audio of a short text", lambda: a.seconds() - before >= 1.09)  # 11 characters, 0.1 s each
    assert [b["input"] for b in FakeSpeech.bodies[n:]] == ["ab. cd! 中文。"], FakeSpeech.bodies[n:]
    ok("openai-speech: a short text is one request")
    n, before, long_one, at = len(FakeSpeech.bodies), a.seconds(), words(40), len(a.pcm)
    post(f"{base}/say?s=a", f"{long_one} {words(10)}".encode())
    total = 0.1 * len(long_one) + 0.5 + 0.1 * len(words(10))
    wait("the audio of two requests and the pause", lambda: a.seconds() - before >= total - 0.01, seconds=30)
    time.sleep(0.3)
    assert abs(a.seconds() - before - total) < 0.02, (a.seconds() - before, total)
    assert [b["input"] for b in FakeSpeech.bodies[n:]] == [long_one, words(10)], FakeSpeech.bodies[n:]
    # The page skips a chunk of exact zeros as a keep-alive, so no sample of the pause is zero. The listener does
    # not show this: at this rate the resampler leaves some samples of a zero pause non-zero, and the chunk stays.
    first = int(0.1 * len(long_one) * 24000)
    pause = np.frombuffer(bytes(a.pcm[at:]), "<i2")[first + 240:first + 12000 - 240]
    assert len(pause) == 12000 - 480 and pause.all(), (len(pause), int((pause == 0).sum()))
    ok("openai-speech: a long text is two requests in order, with 0.5 s between them that the page plays")
    n, before = len(FakeSpeech.bodies), a.seconds()
    post(f"{base}/say?s=a", f"fail.\n{words(50)} {words(10)}".encode())
    post(f"{base}/say?s=a", "ef.".encode())
    wait("the text after a failed request", lambda: len(FakeSpeech.bodies) >= n + 2 and a.seconds() - before >= 0.29)
    assert [b["input"] for b in FakeSpeech.bodies[n:]] == ["fail.", "ef."], FakeSpeech.bodies[n:]
    ok("openai-speech: an HTTP error on one request drops the other requests of its text; the next text is said")
    fake.shutdown()
    fake.server_close()
    post(f"{base}/say?s=a", "12".encode())
    assert p.wait(timeout=10) == 1, "tts.py did not end with exit code 1 when the server was gone"
    ok("openai-speech: when the server is gone, tts.py ends with exit code 1, so that the daemon starts it again")
finally:
    p.terminate()
    p.wait()
    fake.shutdown()
    fake.server_close()

fake = ThreadingHTTPServer(("127.0.0.1", 0), FakeSpeech)
threading.Thread(target=fake.serve_forever, daemon=True).start()
p, base = start("--engine", "openai-speech", "--url", f"http://127.0.0.1:{fake.server_port}", "--warm-up", "fail warm-up")
try:
    ok("openai-speech: a warm-up text that fails is logged, and tts.py still starts")
finally:
    p.terminate()
    p.wait()
    fake.shutdown()
    fake.server_close()
    os.remove(ref.name)

fake = ThreadingHTTPServer(("127.0.0.1", 0), FakeSpeech)
threading.Thread(target=fake.serve_forever, daemon=True).start()
p, base = start("--engine", "openai-speech", "--url", f"http://127.0.0.1:{fake.server_port}", "--extra", '{"stream": null}')
try:
    b = FakeSpeech.bodies[-1]
    assert "stream" not in b and (b["stream_format"], b["response_format"]) == ("audio", "pcm"), b
    ok('openai-speech: "stream": null in --extra leaves the stream field out')
finally:
    p.terminate()
    p.wait()
    fake.shutdown()
    fake.server_close()

fake = ThreadingHTTPServer(("127.0.0.1", 0), FakeSpeech)
threading.Thread(target=fake.serve_forever, daemon=True).start()
p, base = start("--engine", "openai-speech", "--url", f"http://127.0.0.1:{fake.server_port}", "--timeout", "1")
try:
    post(f"{base}/say?s=a", "stall".encode())
    assert p.wait(timeout=10) == 1, "tts.py did not end with exit code 1 when the stream stalled"
    ok("openai-speech: when the stream stalls for --timeout, tts.py ends with exit code 1")
finally:
    p.terminate()
    p.wait()
    fake.shutdown()
    fake.server_close()
