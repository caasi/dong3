"""Reference ASR backend for wingman: keeps a Whisper-family model loaded.

POST a 16 kHz mono 16-bit WAV to / and get the text back as text/plain.
The contract is in skills/wingman/references/backends.md.

Needs: torch, transformers, soundfile; opencc only with --opencc.
"""
import argparse
import io
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote

import soundfile as sf
import torch
from transformers import AutomaticSpeechRecognitionPipeline, WhisperForConditionalGeneration, WhisperProcessor

# set by main(); the handler reads them
args = asr = convert = processor = None
generate = {}
# ThreadingHTTPServer runs each request in its own thread, and one pipeline must not run in two at once.
infer = threading.Lock()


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


def prompt_ids(proc, terms, cap, device):
    """The Whisper prompt for the glossary: the longest prefix of the list whose prompt_ids are at most `cap` long, or None
    when no term fits (or cap is 0)."""
    best = None
    for k in range(1, len(terms) + 1 if cap > 0 else 1):
        ids = proc.get_prompt_ids(", ".join(terms[:k]), return_tensors="pt")
        if len(ids) > cap:
            break
        best = ids
    return best.to(device) if best is not None else None


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        audio, sr = sf.read(io.BytesIO(self.rfile.read(int(self.headers["Content-Length"]))), dtype="float32")
        terms = glossary(self.headers.get("X-Wingman-Glossary"))
        t0 = time.perf_counter()
        # Whisper reads 30 s at a time; longer audio needs long-form generation, which transformers
        # refuses without timestamps. Only above 30 s, because timestamps change the text of a short clip.
        long_form = len(audio) > 30 * sr
        with infer:
            prompt = prompt_ids(processor, terms, args.prompt_tokens, args.device) if terms else None
            kwargs = {**generate, **({"prompt_ids": prompt} if prompt is not None else {})}
            text = convert(asr({"raw": audio, "sampling_rate": sr}, generate_kwargs=kwargs,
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


def main():
    global args, asr, convert, processor, generate
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--model", required=True, help="model directory or Hugging Face id, for example openai/whisper-large-v3")
    ap.add_argument("--port", type=int, required=True)
    # The wingman server is the part that faces the LAN; this backend needs no wider address.
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--device", default="cuda", help="cuda, mps (Apple Silicon) or cpu")
    # Language detection on short clips can pick the wrong language; set it when you know it.
    ap.add_argument("--language", help="Whisper language code, for example en or zh; omit to detect")
    ap.add_argument("--opencc", help="OpenCC conversion applied to the text, for example s2twp")
    ap.add_argument("--prompt-tokens", type=int, default=90,
                    help="most tokens of the glossary that go to the model as a prompt (X-Wingman-Glossary). 0 sends no prompt. Default 90")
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
    print(f"ready on {args.host}:{args.port}, device {args.device}", flush=True)
    ThreadingHTTPServer((args.host, args.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
