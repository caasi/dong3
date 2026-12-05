"""Reference speaker-check backend for wingman: is this utterance the voice of the owner?

POST a 16 kHz mono 16-bit WAV to / with ?text=<the ASR text>, and &ptt=1 for push-to-talk.
The answer is JSON: {"accept": bool, "score": number or null, "state": "enrolling" or "checking"}.
POST /reset deletes the voiceprints, and the enrollment starts again.
Every request needs the header X-Wingman-Speaker: 1.
The contract is in skills/wingman/references/backends.md.

Needs: numpy, soundfile, sherpa-onnx, and a speaker-embedding model, for example
3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx (CAM++). It runs on the CPU.
"""
import argparse
import io
import json
import os
import re
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

import numpy as np

# Measured in the spike of dong3#120 (pass 2c): of the first 8 candidates, the 5 that agree most
# with the others make the voiceprint. A noise cut among the 8 agreed least and was not kept.
POOL, KEEP = 8, 5
# A new voiceprint comes only from push-to-talk utterances that fit every voiceprint badly (a score
# under FIT): a new microphone, when the browser gives no device id. FIT is above the threshold on
# purpose: in a run on the owner's recordings, the first push-to-talk utterances on the iPhone scored
# 0.45, 0.40 and 0.34 against the headset voiceprint, so a rule "under the threshold" learned no iPhone
# voiceprint, and later iPhone utterances with a fan scored 0.31 to 0.35 and were dropped.
# 3 and 0.5 are not measured.
NEW_FROM_PTT, FIT = 3, 0.5
MAX_VOICEPRINTS = 4
MIN_SECONDS = 1.5
LOOP = re.compile(r"(.{1,4})\1{4,}", re.S)  # a repeat loop of the ASR: the same short text 5 or more times


def allowed(headers):
    """A web page in a browser on this machine can POST to 127.0.0.1, and it could reset or train the
    voiceprints. A browser sends a custom header only after a CORS preflight, which this backend never
    answers, so a page cannot send this one."""
    return headers.get("X-Wingman-Speaker") == "1"


def candidate(text, seconds):
    """Can this utterance become part of a voiceprint? The ASR gave text, no repeat loop, long enough."""
    return seconds > MIN_SECONDS and bool(text.strip()) and not LOOP.search(text)


def unit(v):
    return v / np.linalg.norm(v)


def choose(pool, keep=KEEP):
    """pool: (embedding, ptt) pairs. Push-to-talk first, because it is surely the owner; then the
    embeddings with the highest mean score against the others."""
    E = np.array([e for e, _ in pool])
    S = E @ E.T
    np.fill_diagonal(S, np.nan)
    agree = np.nanmean(S, axis=1)
    order = sorted(range(len(pool)), key=lambda i: (not pool[i][1], -agree[i]))
    return [pool[i][0] for i in order[:keep]]


class Voiceprints:
    """The enrollment and the check. Not thread-safe: the caller holds a lock."""

    def __init__(self, store, threshold):
        self.store, self.threshold = store, threshold
        self.prints, self.used = [], []
        if os.path.exists(store):
            with open(store) as f:
                saved = json.load(f)
            self.prints = [np.array(v, dtype=np.float32) for v in saved["voiceprints"]]
            self.used = saved.get("used", [0.0] * len(self.prints))
        self.pool, self.new = [], []

    def check(self, emb, text, seconds, ptt):
        emb = unit(np.asarray(emb, dtype=np.float32))
        good = candidate(text, seconds)
        if not self.prints:
            if good:
                self.pool.append((emb, ptt))
            if len(self.pool) >= POOL:
                self._add(choose(self.pool))
                self.pool = []
            return {"accept": True, "score": None, "state": "enrolling"}
        scores = [float(emb @ p) for p in self.prints]
        best = int(np.argmax(scores))
        accept = ptt or scores[best] >= self.threshold
        if scores[best] >= self.threshold:
            self.used[best] = time.time()
            self._save()  # the time of the last match decides which voiceprint goes first, also after a restart
        if ptt and good and scores[best] < FIT:
            self.new.append(emb)
            if len(self.new) >= NEW_FROM_PTT:
                self._add(self.new)
                self.new = []
        elif ptt and good:
            # Only bad fits in a row count: else bad fits from other hours, microphones or noise
            # add up to one voiceprint of none of them.
            self.new = []
        return {"accept": accept, "score": round(scores[best], 3), "state": "checking"}

    def reset(self):
        self.prints, self.used, self.pool, self.new = [], [], [], []
        if os.path.exists(self.store):
            os.remove(self.store)

    def _add(self, embs):
        if len(self.prints) >= MAX_VOICEPRINTS:  # the one that matched least recently goes
            old = int(np.argmin(self.used))
            del self.prints[old], self.used[old]
        self.prints.append(unit(np.mean(embs, axis=0)))
        self.used.append(time.time())
        self._save()

    def _save(self):
        # A voiceprint identifies the voice: private data, owner only.
        tmp = self.store + ".tmp"
        with open(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
            json.dump({"voiceprints": [p.tolist() for p in self.prints], "used": self.used}, f)
        os.replace(tmp, self.store)


def main():
    import soundfile as sf
    import sherpa_onnx

    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--model", required=True, help="the speaker-embedding model (.onnx)")
    ap.add_argument("--store", required=True, help="the JSON file of the voiceprints")
    ap.add_argument("--port", type=int, required=True)
    # The wingman server is the part that faces the LAN; this backend needs no wider address.
    ap.add_argument("--host", default="127.0.0.1")
    # Spike pass 2c: the owner scored 0.40 or more, noise cuts 0.25 or less. Another person can score
    # more than 0.35: in pass 1, 1% of the other speakers scored 0.437 or more.
    ap.add_argument("--threshold", type=float, default=0.35)
    ap.add_argument("--threads", type=int, default=1)
    args = ap.parse_args()

    extractor = sherpa_onnx.SpeakerEmbeddingExtractor(
        sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=args.model, num_threads=args.threads))
    prints = Voiceprints(args.store, args.threshold)
    lock = threading.Lock()

    def embed(audio, sr):
        s = extractor.create_stream()
        s.accept_waveform(sr, audio)
        s.input_finished()
        return np.array(extractor.compute(s))

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            u = urlparse(self.path)
            body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
            if not allowed(self.headers):
                self.send_response(403)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            if u.path == "/reset":
                with lock:
                    prints.reset()
                print("voiceprints deleted", flush=True)
                return self.answer({"state": "enrolling"})
            q = parse_qs(u.query)
            text, ptt = q.get("text", [""])[0], q.get("ptt", [""])[0] == "1"
            audio, sr = sf.read(io.BytesIO(body), dtype="float32")
            with lock:
                result = prints.check(embed(audio, sr), text, len(audio) / sr, ptt)
            print(f"speaker {len(audio) / sr:.1f}s ptt={int(ptt)}: {result}", flush=True)
            self.answer(result)

        def answer(self, obj):
            data = json.dumps(obj).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, *a):
            pass

    print(f"ready on {args.host}:{args.port}, {len(prints.prints)} voiceprints", flush=True)
    ThreadingHTTPServer((args.host, args.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
