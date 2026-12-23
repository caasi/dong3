"""A TTS server with an OpenAI-compatible speech API (POST /v1/audio/speech) as an engine: the engine sends
each text to the server in as few requests as its length permits, and streams back the PCM. It loads no model, so it needs only numpy.

It asks for a raw PCM stream: "stream": true, "stream_format": "audio", "response_format": "pcm".
With --extra '{"stream": null}', it sends no "stream" field. vLLM-Omni
(https://github.com/vllm-project/vllm-omni) and index-tts-platform (https://github.com/yangohuang/index-tts-platform)
serve this API. "ref_audio" (the voice to clone) is an extension of vLLM-Omni, not of the OpenAI API.
"""
import argparse
import base64
import json
import time
import urllib.error
import urllib.request

import numpy as np
from ttslib import PAUSE_S, EngineLost, pack_requests


class Engine:
    streams = True

    def __init__(self, argv, convert):
        ap = argparse.ArgumentParser(prog="tts.py --engine openai-speech", allow_abbrev=False)
        ap.add_argument("--url", required=True, help="base URL of the server, for example http://127.0.0.1:18251")
        ap.add_argument("--rate", type=int, default=24000,
                        help="sample rate of the PCM that the server sends. Default 24000 (OpenAI); IndexTTS-2.5 sends 22050")
        ap.add_argument("--model", help='the "model" field')
        ap.add_argument("--voice", help='the "voice" field: a voice name that the server knows')
        ap.add_argument("--ref-wav", help='a recording of the voice, sent as "ref_audio" with each request')
        ap.add_argument("--extra", default="{}",
                        help='more fields of the request, as a JSON object. "stream": null leaves the stream field out')
        ap.add_argument("--no-speed", action="store_true", help='do not send "speed": for a server that accepts only 1.0')
        ap.add_argument("--timeout", type=float, default=300,
                        help="seconds to wait for the answer to a request, and for each chunk of it. Default 300")
        ap.add_argument("--wait", type=float, default=900, help="seconds to wait for the server to answer. Default 900")
        ap.add_argument("--warm-up", action="append", default=[], metavar="TEXT",
                        help="a text to say before ready; give one for each language of the replies")
        a = ap.parse_args(argv)
        self.url = a.url.rstrip("/") + "/v1/audio/speech"
        self.rate, self.has_speed, self.timeout = a.rate, not a.no_speed, a.timeout
        self.body = json.loads(a.extra)
        # "stream": null leaves the field out: speech.cpp refuses each field that it does not know.
        self.send_stream = self.body.pop("stream", True) is not None
        for key, value in (("model", a.model), ("voice", a.voice)):
            if value:
                self.body[key] = value
        if a.ref_wav:
            with open(a.ref_wav, "rb") as f:
                self.body["ref_audio"] = "data:audio/wav;base64," + base64.b64encode(f.read()).decode()
        self._wait(a.url, a.wait)
        # The first request in a language can be slow: index-tts-platform took 40 s for the first English text.
        for text in a.warm_up:
            try:
                for _ in self.say(convert(text), 1.0):
                    pass
            except RuntimeError as e:  # as for the warm-up of tts.py: log it and start. EngineLost still ends tts.py.
                print(f"warm-up failed: {e}", flush=True)

    @staticmethod
    def _wait(base, seconds):
        # The server can load its model for minutes, and it can start at the same time as this backend.
        end = time.monotonic() + seconds
        while True:
            try:
                urllib.request.urlopen(base, timeout=5).close()
                return
            except urllib.error.HTTPError:  # it answers, with any status
                return
            except OSError:
                if time.monotonic() > end:
                    raise SystemExit(f"no answer from {base} in {seconds:.0f} s")
                time.sleep(2)

    def say(self, text, speed):
        # A server can lose the end of a long text (backends.md, "TTS with an OpenAI-compatible server").
        for i, part in enumerate(pack_requests(text)):
            if i:
                # Not zeros: tts.py sends them as they are, and the page skips a chunk of exact zeros as a keep-alive.
                yield np.full(int(PAUSE_S * self.rate), 4 / 32767, np.float32)
            yield from self._request(part, speed)

    def _request(self, text, speed):
        body = dict(self.body, input=text, stream_format="audio", response_format="pcm")
        if self.send_stream:
            body["stream"] = True
        if self.has_speed:
            body["speed"] = speed
        req = urllib.request.Request(self.url, data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
        try:
            r = urllib.request.urlopen(req, timeout=self.timeout)
        except urllib.error.HTTPError as e:  # the server answers, but not for this text
            raise RuntimeError(f"HTTP {e.code}: {e.read()[:300].decode(errors='replace')}") from None
        except OSError as e:  # no answer: a restart of tts.py waits for the server again (--wait)
            raise EngineLost(f"{self.url}: {e}") from None
        # When tts.py stops reading (/stop), the generator closes, and the closed connection tells the server.
        with r:
            odd = b""  # a chunk can end in the middle of a sample
            while True:
                try:
                    chunk = r.read1(16384)
                except TimeoutError as e:  # the server stalls: it cannot work, as when it does not answer
                    raise EngineLost(f"{self.url}: {e}") from None
                if not chunk:
                    return
                chunk = odd + chunk
                n = len(chunk) // 2 * 2
                odd = chunk[n:]
                if n:
                    yield np.frombuffer(chunk[:n], "<i2").astype(np.float32) / 32768
