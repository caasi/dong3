"""Streaming ASR backend for wingman: keeps a Qwen3-ASR model loaded with vLLM.

It serves the ASR contract and the streaming ASR contract of skills/wingman/references/backends.md:
  POST /                 a 16 kHz mono 16-bit WAV of one utterance -> the text, text/plain
  POST /stream?id=<id>   one piece of an utterance, raw 16-bit PCM -> the partial text, text/plain
  POST /finish?id=<id>   the last piece (can be empty) -> {"text": ..., "pieces": <count of /stream calls>}
  POST /cancel?id=<id>   -> 204

Needs: qwen-asr[vllm] (a CUDA GPU), soundfile, numpy; opencc only with --opencc.
"""
import argparse
import io
import json
import re
import signal
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlparse

import numpy as np
import soundfile as sf
from qwen_asr import Qwen3ASRModel
from qwen_asr.inference.utils import split_audio_into_chunks

SR = 16000
# ThreadingHTTPServer runs each request in its own thread, and one engine must not run in two at once.
# The lock also guards `streams`.
infer = threading.Lock()
streams = {}  # id -> {"state": the streaming state of qwen-asr, "pieces": count of /stream calls, "at": last request}
args = asr = convert = None  # set by main()
ID = re.compile(r"[0-9A-Za-z-]{1,80}")


def pcm(raw):
    return np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768


def joined(texts):
    """Join the texts of the chunks of one utterance. qwen-asr strips each text, so a space goes back only where English
    needs one: after an ASCII character that is not a space (a letter, a digit, punctuation, a bracket, a quote), before a
    Latin letter or a digit. Chinese has none."""
    out = ""
    for t in texts:
        if out and t and out[-1].isascii() and not out[-1].isspace() and t[0].isascii() and t[0].isalnum():
            out += " "
        out += t
    return out


def glossary(header):
    """The terms of the X-Wingman-Glossary header (percent-encoded JSON list of strings; backends.md). A header that does
    not parse gives no terms and one log line: the request still runs, as if the header was not there."""
    if not header:
        return []
    try:
        terms = json.loads(unquote(header))
        if isinstance(terms, list) and all(isinstance(t, str) for t in terms):
            return [t for t in terms if t.strip()]
    except ValueError:
        pass
    print("asr: the X-Wingman-Glossary header is not a JSON list of strings; no glossary for this request", flush=True)
    return []


def whole(raw, terms=()):
    audio, sr = sf.read(io.BytesIO(raw), dtype="float32")
    # One call stops at max_new_tokens on long audio: cut at quiet points.
    parts = [c for c, _ in split_audio_into_chunks(audio, sr, max_chunk_sec=30)] if len(audio) > 30 * sr else [audio]
    return joined(asr.transcribe(audio=(p, sr), context=", ".join(terms), language=args.language)[0].text for p in parts)


def sweeper():
    """Drop each stream with no request for --idle-sec, also when no other request comes: its page went away."""
    while True:
        time.sleep(min(args.idle_sec, 5))
        with infer:
            now = time.monotonic()
            for k in [k for k, s in streams.items() if now - s["at"] > args.idle_sec]:
                del streams[k]


def whole_characters(state):
    """Make the rollback of finish_streaming_transcribe() end between two characters. qwen-asr 0.0.6 puts the text
    without its last `unfixed_token_num` tokens in the prompt. One Chinese character after a space is three tokens, so
    the cut can be in a character, and its bytes then come back as U+FFFD in the text (dong3 #179).
    streaming_transcribe() has this search, and finish_streaming_transcribe() does not. The state is not used again
    after finish, so the larger number stays.
    Known limit (backends.md): finish keeps one token or more. With --language the text has no "language X<asr_text>"
    header, so in a short text that one token can be a part of the first character, and no number here removes it."""
    tokenizer = asr.processor.tokenizer
    ids = tokenizer.encode(state._raw_decoded)
    k = int(state.unfixed_token_num)
    while len(ids) - k > 1 and "\ufffd" in tokenizer.decode(ids[: len(ids) - k]):
        k += 1
    state.unfixed_token_num = k


def step(what, sid, raw, terms=()):
    """One request of a stream. The caller holds the lock. The terms go into the state when the stream starts."""
    if what == "cancel":
        streams.pop(sid, None)
        return None
    if what == "stream":
        if sid not in streams:
            streams[sid] = {"state": asr.init_streaming_state(context=", ".join(terms), language=args.language,
                                                              chunk_size_sec=args.chunk_sec),
                            "pieces": 0}
        s = streams[sid]
        s["at"] = time.monotonic()
        s["pieces"] += 1
        asr.streaming_transcribe(pcm(raw), s["state"])
        return s["state"].text
    # finish: an unknown id (never started, or dropped after --idle-sec) answers 0 pieces, and wingman falls back.
    s = streams.pop(sid, None)
    if not s:
        return {"text": "", "pieces": 0}
    if raw:
        asr.streaming_transcribe(pcm(raw), s["state"])
    whole_characters(s["state"])
    asr.finish_streaming_transcribe(s["state"])
    return {"text": convert(s["state"].text.strip()), "pieces": s["pieces"]}


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        u = urlparse(self.path)
        raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        what = u.path.strip("/")
        terms = glossary(self.headers.get("X-Wingman-Glossary"))
        t0 = time.perf_counter()
        if what == "":
            with infer:
                text = convert(whole(raw, terms).strip())
            print(f"asr {(len(raw) - 44) / 2 / SR:.1f}s audio in {time.perf_counter() - t0:.2f}s: {text}", flush=True)
            return self.answer(200, "text/plain; charset=utf-8", text)
        sid = parse_qs(u.query).get("id", [""])[0]
        if what not in ("stream", "finish", "cancel") or not ID.fullmatch(sid):
            return self.answer(404)
        with infer:
            out = step(what, sid, raw, terms)
        if what == "cancel":
            return self.answer(204)
        if what == "stream":
            return self.answer(200, "text/plain; charset=utf-8", convert(out))
        print(f"asr stream {sid}: {out['pieces']} pieces, finish in {time.perf_counter() - t0:.2f}s: {out['text']}", flush=True)
        return self.answer(200, "application/json", json.dumps(out, ensure_ascii=False))

    def answer(self, status, kind=None, text=None):
        body = text.encode() if text is not None else b""
        self.send_response(status)
        if kind:
            self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass


# vLLM starts its engine in a child process that imports this file again: the start must be in main().
def main():
    global args, asr, convert
    # SIGTERM must end the vLLM engine too: by default Python ends at once, and the engine child keeps the GPU memory
    # (measured for #169). SystemExit runs the shutdown of vLLM.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--model", required=True, help="model directory or Hugging Face id, for example Qwen/Qwen3-ASR-1.7B")
    ap.add_argument("--port", type=int, required=True)
    # The wingman server is the part that faces the LAN; this backend needs no wider address.
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--language", help="Qwen3-ASR language name, for example Chinese; omit to detect (for mixed languages)")
    ap.add_argument("--opencc", help="OpenCC conversion applied to the text, for example s2twp")
    # Keep it equal to asr.stream.piece_ms: the model decodes once for each chunk of this length.
    ap.add_argument("--chunk-sec", type=float, default=1.0, help="audio for one decode step of a stream. Default 1.0")
    # 0.4 with the two options below fit next to a TTS and a speaker backend on a 16 GB GPU (dong3 #169).
    ap.add_argument("--gpu-memory-utilization", type=float, default=0.4)
    ap.add_argument("--idle-sec", type=float, default=30, help="drop a stream with no request for this long. Default 30")
    args = ap.parse_args()

    asr = Qwen3ASRModel.LLM(model=args.model, gpu_memory_utilization=args.gpu_memory_utilization, max_model_len=4096,
                            max_new_tokens=1024, max_num_batched_tokens=2048, enforce_eager=True)
    if args.opencc:
        from opencc import OpenCC
        convert = OpenCC(args.opencc).convert
    else:
        convert = str
    # The first decode after the load is slow (3.9 s for the first piece, measured for #169): pay it before ready.
    silence = b"\0" * int(2 * args.chunk_sec * SR)
    step("stream", "warm-up", silence)
    step("finish", "warm-up", silence[: len(silence) // 4])
    threading.Thread(target=sweeper, daemon=True).start()
    print(f"ready on {args.host}:{args.port}, device cuda", flush=True)
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    try:
        server.serve_forever()
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
