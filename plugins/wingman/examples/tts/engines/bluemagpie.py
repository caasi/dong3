"""BlueMagpie-TTS (Taiwanese Mandarin and Mandarin-English code-switching), reference-clip cloning: it
copies the voice, and the way of speaking, of one recording. It needs no transcript.

Run tts.py with a Python environment where the BlueMagpie-TTS checkout is installed
(https://github.com/OpenFormosa/BlueMagpie-TTS, `pip install -e .`). Its weights:
https://huggingface.co/OpenFormosa/BlueMagpie-TTS. Output is 48 kHz.
"""
import argparse
import os


class Engine:
    def __init__(self, argv, convert):
        ap = argparse.ArgumentParser(prog="tts.py --engine bluemagpie", allow_abbrev=False)
        ap.add_argument("--model", required=True, help="model directory with config.json, tokenizer.json and the weights")
        ap.add_argument("--reference-wav", required=True, help="a clean recording of the voice, 3 s or more")
        ap.add_argument("--cfg", type=float, default=2.0, help="guidance strength; the model card suggests 2.0 to 2.8")
        ap.add_argument("--timesteps", type=int, default=10, help="sampling steps: more is slower and usually better")
        ap.add_argument("--device", default="cuda")
        # Streaming has no retry of a bad result and no speech rate (BlueMagpie raises on speed != 1 there).
        ap.add_argument("--no-stream", action="store_true",
                        help="synthesize each sentence whole: retries a bad result and obeys --speed, but starts later")
        a = ap.parse_args(argv)
        from transformers import PreTrainedTokenizerFast
        from bluemagpie import BlueMagpieModel

        tok = PreTrainedTokenizerFast(tokenizer_file=os.path.join(a.model, "tokenizer.json"))
        self.model = BlueMagpieModel.from_local(a.model, tokenizer=tok, training=False, device=a.device)
        self.rate = self.model.sample_rate
        self.streams, self.has_speed = not a.no_stream, a.no_stream
        self.kw = {"reference_wav_path": a.reference_wav, "cfg_value": a.cfg, "inference_timesteps": a.timesteps}

    def say(self, text, speed):
        if self.streams:
            for c in self.model.generate_streaming(target_text=text, **self.kw):
                yield c.squeeze().float().cpu().numpy()
        else:
            yield self.model.generate(target_text=text, speed=speed, retry_badcase=True, **self.kw).squeeze().float().cpu().numpy()
