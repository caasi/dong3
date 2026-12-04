"""Reference ASR backend for wingman: keeps a Whisper-family model loaded.

POST a 16 kHz mono 16-bit WAV to / and get the text back as text/plain.
The contract is in skills/wingman/references/backends.md.

Needs: torch, transformers, soundfile; opencc only with --opencc.
"""
import argparse
import io
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import soundfile as sf
import torch
from transformers import AutomaticSpeechRecognitionPipeline, WhisperForConditionalGeneration, WhisperProcessor

ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
ap.add_argument("--model", required=True, help="model directory or Hugging Face id, for example openai/whisper-large-v3")
ap.add_argument("--port", type=int, required=True)
# The wingman server is the part that faces the LAN; this backend needs no wider address.
ap.add_argument("--host", default="127.0.0.1")
ap.add_argument("--device", default="cuda", help="cuda, mps (Apple Silicon) or cpu")
# Language detection on short clips can pick the wrong language; set it when you know it.
ap.add_argument("--language", help="Whisper language code, for example en or zh; omit to detect")
ap.add_argument("--opencc", help="OpenCC conversion applied to the text, for example s2twp")
args = ap.parse_args()

dtype = torch.float16 if args.device == "cuda" else torch.float32
processor = WhisperProcessor.from_pretrained(args.model)
model = WhisperForConditionalGeneration.from_pretrained(args.model, torch_dtype=dtype).to(args.device).eval()
asr = AutomaticSpeechRecognitionPipeline(model=model, tokenizer=processor.tokenizer, feature_extractor=processor.feature_extractor,
                                         torch_dtype=dtype, device=args.device)
generate = {"task": "transcribe", **({"language": args.language} if args.language else {})}
if args.opencc:
    from opencc import OpenCC
    convert = OpenCC(args.opencc).convert
else:
    convert = str
# ThreadingHTTPServer runs each request in its own thread, and one pipeline must not run in two at once.
infer = threading.Lock()


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        audio, sr = sf.read(io.BytesIO(self.rfile.read(int(self.headers["Content-Length"]))), dtype="float32")
        t0 = time.perf_counter()
        # Whisper reads 30 s at a time; longer audio needs long-form generation, which transformers
        # refuses without timestamps. Only above 30 s, because timestamps change the text of a short clip.
        long_form = len(audio) > 30 * sr
        with infer:
            text = convert(asr({"raw": audio, "sampling_rate": sr}, generate_kwargs=generate,
                               return_timestamps=long_form)["text"].strip())
        print(f"asr {len(audio) / sr:.1f}s audio in {time.perf_counter() - t0:.2f}s: {text}", flush=True)
        body = text.encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass


print(f"ready on {args.host}:{args.port}, device {args.device}", flush=True)
ThreadingHTTPServer((args.host, args.port), Handler).serve_forever()
