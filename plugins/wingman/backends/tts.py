"""Reference TTS backend for wingman: keeps CosyVoice 3 loaded and clones the voice of one prompt.

POST /say?s=<session> takes text (&speed= sets the rate of this text), GET /audio?s=<session>
streams 16-bit 24 kHz mono PCM of that session to its listeners, POST /stop?s=<session> drops what
is queued and what is being said for that session. Other sessions are not affected.
The contract is in skills/wingman/references/backends.md.

Run it with the Python environment of a CosyVoice checkout (https://github.com/FunAudioLLM/CosyVoice).
"""
import argparse
import os
import queue
import sys
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
ap.add_argument("--cosyvoice", required=True, help="path of the CosyVoice checkout")
ap.add_argument("--model", required=True, help="model directory, for example Fun-CosyVoice3-0.5B")
ap.add_argument("--prompt-wav", required=True, help="a short recording of the voice to use")
ap.add_argument("--prompt-text", required=True, help="the words spoken in --prompt-wav")
ap.add_argument("--port", type=int, required=True)
# The wingman server is the part that faces the LAN; this backend needs no wider address.
ap.add_argument("--host", default="127.0.0.1")
ap.add_argument("--speed", type=float, default=1.0, help="default speech rate")
ap.add_argument("--fp16", action="store_true", help="half precision on the GPU")
ap.add_argument("--opencc", help="OpenCC conversion applied to all text before synthesis, for example t2s")
args = ap.parse_args()

checkout = os.path.abspath(args.cosyvoice)
sys.path[:0] = [checkout, os.path.join(checkout, "third_party", "Matcha-TTS")]
from cosyvoice.cli.cosyvoice import AutoModel  # noqa: E402  (needs the sys.path above)

if args.opencc:
    import opencc
    convert = opencc.OpenCC(args.opencc).convert
else:
    convert = str

model = AutoModel(model_dir=args.model, fp16=args.fp16)
# CosyVoice 3 expects this system prompt in front of the prompt transcript.
assert model.add_zero_shot_spk("You are a helpful assistant.<|endofprompt|>" + convert(args.prompt_text), args.prompt_wav, "v")
RATE = model.sample_rate

# One model, so one synthesis loop for all sessions; the session id keeps their audio apart.
texts: "queue.Queue[tuple[str, str, float, int]]" = queue.Queue()  # session, text, speed, gen at /say
listeners: "dict[str, list[queue.Queue[bytes]]]" = {}
lock = threading.Lock()
# POST /stop?s= increments the session's value. An utterance whose value from /say is older is dropped:
# before synthesis when it is still queued, between two chunks when it is being said.
gen: "dict[str, int]" = {}


def synth():
    while True:
        sid, text, speed, mine = texts.get()
        if gen.get(sid, 0) != mine:
            continue
        t0 = time.perf_counter()
        try:
            for out in model.inference_zero_shot(convert(text), "", "", zero_shot_spk_id="v", stream=True, speed=speed):
                pcm = (out["tts_speech"].squeeze(0).clamp(-1, 1).numpy() * 32767).astype("<i2").tobytes()
                with lock:  # the same lock as the increment and drain of /stop: a stopped chunk is never put
                    if gen.get(sid, 0) != mine:
                        break
                    for q in listeners.get(sid, []):
                        q.put(pcm)
        except Exception as e:  # one text that the model cannot say (CosyVoice raised on "咳。") must not end this loop
            print(f"could not say {text!r}: {e}", flush=True)
            continue
        print(f"said {len(text)} chars in {time.perf_counter() - t0:.1f}s", flush=True)


def session(url):
    return urllib.parse.parse_qs(url.query).get("s", [""])[0]  # no s: one shared default session


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        url = urllib.parse.urlparse(self.path)
        if url.path != "/audio":
            self.send_error(404)
            return
        sid = session(url)
        q: "queue.Queue[bytes]" = queue.Queue()
        with lock:
            listeners.setdefault(sid, []).append(q)
        self.send_response(200)
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            while True:
                try:
                    self.wfile.write(q.get(timeout=15))
                except queue.Empty:
                    self.wfile.write(b"\0\0" * (RATE // 100))  # 10 ms of silence keeps an idle stream open
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            with lock:
                listeners[sid].remove(q)
                if not listeners[sid]:
                    del listeners[sid]

    def do_POST(self):
        url = urllib.parse.urlparse(self.path)
        sid = session(url)
        if url.path == "/stop":  # barge-in
            with lock:
                gen[sid] = gen.get(sid, 0) + 1
                for q in listeners.get(sid, []):  # audio that is made but not sent yet
                    try:
                        while True:
                            q.get_nowait()
                    except queue.Empty:  # the stream thread can take the last chunk at the same time
                        pass
        elif url.path == "/say":
            text = self.rfile.read(int(self.headers["Content-Length"])).decode().strip()
            speed = float(urllib.parse.parse_qs(url.query).get("speed", [args.speed])[0])
            if text:
                texts.put((sid, text, speed, gen.get(sid, 0)))
        else:
            self.send_error(404)
            return
        self.send_response(204)
        self.end_headers()

    def log_message(self, *a):
        pass


# Without the synth thread the server still accepts /say but never speaks. End the process instead, so that
# the wingman daemon sees the exit and starts the backend again.
def fatal(a):
    print(f"the {a.thread.name} thread failed: {a.exc_type.__name__}: {a.exc_value}", flush=True)
    os._exit(1)


threading.excepthook = fatal
threading.Thread(target=synth, name="synth", daemon=True).start()
print(f"ready on {args.host}:{args.port}, speed {args.speed}, rate {RATE}", flush=True)
ThreadingHTTPServer((args.host, args.port), Handler).serve_forever()
