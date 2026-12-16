"""Example TTS server for wingman: keeps one TTS engine loaded and speaks with one voice. wingman needs only
the contract below, not this file.

POST /say?s=<session> takes text (&speed= sets the rate of this text), GET /audio?s=<session>
streams 16-bit 24 kHz mono PCM of that session to its listeners, POST /stop?s=<session> drops what
is queued and what is being said for that session. Other sessions are not affected.
GET /voices gives the voice and its languages (--voice-name, --languages), so that /wingman:reload knows what
this backend can do.
The contract is in skills/wingman/references/backends.md.

--engine picks the engine: cosyvoice (the default), bluemagpie, indextts, qwen3, openai-speech, or the path of a .py
file. Run this file with the Python environment of that engine. The arguments that this file does not
know go to the engine; --engine <name> --help lists both.
"""
import argparse
import json
import os
import queue
import sys
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # python -I leaves this directory out
from ttslib import RATE, EngineLost, Resampler, load_engine, split_sentences  # noqa: E402

# allow_abbrev=False: an engine argument such as --model must not be read as an abbreviation of ours.
ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter,
                             allow_abbrev=False, add_help=False)
ap.add_argument("--engine", default="cosyvoice", help="cosyvoice, bluemagpie, indextts, qwen3, openai-speech, or a .py file")
# --help belongs to the engine (add_help=False above): the shell prints its own arguments, then the engine prints its.
helping = bool({"-h", "--help"} & set(sys.argv[1:]))
ap.add_argument("--port", type=int, required=not helping)
# The wingman server is the part that faces the LAN; this backend needs no wider address.
ap.add_argument("--host", default="127.0.0.1")
ap.add_argument("--speed", type=float, default=1.0, help="default speech rate")
ap.add_argument("--opencc", help="OpenCC conversion applied to all text before synthesis, for example t2s")
ap.add_argument("--voice-name", help="the name of the voice in GET /voices (default: the engine name)")
ap.add_argument("--languages", default="", help="the languages of the voice in GET /voices, comma-separated, for example English,Japanese")
args, rest = ap.parse_known_args()
if helping:
    ap.print_help()
    print(f"\nArguments of the {args.engine} engine:\n", flush=True)
    load_engine(args.engine)(rest, str)  # its parser prints its help and exits

if args.opencc:
    import opencc
    convert = opencc.OpenCC(args.opencc).convert
else:
    convert = str

Engine = load_engine(args.engine)
engine = Engine(rest, convert)  # parses its own arguments, then loads the model
if not getattr(engine, "has_speed", True) and args.speed != 1.0:
    print(f"the {args.engine} engine has no speech rate: --speed {args.speed} is ignored", flush=True)
# The first synthesis after a load is slow (BlueMagpie: first audio after 0.6 to 1.5 s cold, 0.2 s warm). Do it before
# "ready", so that the first reply does not wait for it.
try:
    for _ in engine.say("OK.", args.speed):
        pass
except EngineLost as e:
    raise SystemExit(f"the {args.engine} engine cannot work: {e}")
except Exception as e:
    print(f"warm-up failed: {e}", flush=True)

# One model, so one synthesis loop for all sessions; the session id keeps their audio apart.
texts: "queue.Queue[tuple[str, str, float, int]]" = queue.Queue()  # session, text, speed, gen at /say
listeners: "dict[str, list[queue.Queue[bytes]]]" = {}
lock = threading.Lock()
# POST /stop?s= increments the session's value. An utterance whose value from /say is older is dropped:
# before synthesis when it is still queued, between two chunks when it is being said.
gen: "dict[str, int]" = {}


def pcm16(x):
    return (x.clip(-1, 1) * 32767).astype("<i2").tobytes()


def put(sid, mine, pcm):
    """Sends pcm to the listeners of sid. False when /stop came after the /say of this text."""
    with lock:  # the same lock as the increment and drain of /stop: a stopped chunk is never put
        if gen.get(sid, 0) != mine:
            return False
        for q in listeners.get(sid, []):
            q.put(pcm)
    return True


def speak(sid, piece, speed, mine):
    r = Resampler(engine.rate)
    for chunk in engine.say(convert(piece), speed):
        if not put(sid, mine, pcm16(r.process(chunk))):
            return False
    return put(sid, mine, pcm16(r.flush()))


def synth():
    while True:
        sid, text, speed, mine = texts.get()
        # An engine that gives no audio before the whole text is done gets one sentence at a time, so the first
        # sentence plays sooner and /stop takes effect between two sentences.
        pieces = [text] if engine.streams else split_sentences(text)
        t0 = time.perf_counter()
        for piece in pieces:
            if gen.get(sid, 0) != mine:  # stopped while queued: do not spend the GPU on it
                break
            try:
                if not speak(sid, piece, speed, mine):
                    break
            except EngineLost as e:
                print(f"the {args.engine} engine cannot work any more: {e}", flush=True)
                os._exit(1)  # SystemExit in a thread ends only the thread
            except Exception as e:  # one text that the model cannot say (CosyVoice raised on "咳。") must not end this loop
                print(f"could not say {piece!r}: {e}", flush=True)
        print(f"said {len(text)} chars in {time.perf_counter() - t0:.1f}s", flush=True)


def session(url):
    return urllib.parse.parse_qs(url.query).get("s", [""])[0]  # no s: one shared default session


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        url = urllib.parse.urlparse(self.path)
        if url.path == "/voices":
            name = args.voice_name or os.path.splitext(os.path.basename(args.engine))[0]
            languages = [x.strip() for x in args.languages.split(",") if x.strip()]
            body = json.dumps({"voices": [{"name": name, "languages": languages}]}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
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
server = ThreadingHTTPServer((args.host, args.port), Handler)  # bind first: "ready" means that the port answers
print(f"ready on {args.host}:{args.port}, engine {args.engine}, speed {args.speed}, engine rate {engine.rate}", flush=True)
server.serve_forever()
