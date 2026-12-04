"""Qwen3-TTS Base: clones the voice of one recording. With --ref-text (the words in the recording) it
also copies the way of speaking; without it, only the voice (speaker embedding), which is the mode for a
recording in another language than the text.

Run tts.py with a Python environment that has the qwen-tts package (https://github.com/QwenLM/Qwen3-TTS),
or the streaming fork https://github.com/rekuenkdr/Qwen3-TTS-streaming (Apache-2.0, pin
transformers==4.57.3). The upstream package gives no audio before a whole sentence is done; with the fork,
this engine streams. Weights: Qwen/Qwen3-TTS-12Hz-1.7B-Base or Qwen/Qwen3-TTS-12Hz-0.6B-Base. Output is 24 kHz.
"""
import argparse

import numpy as np

# The two-phase settings of the fork's README: small first chunks for a fast start, then larger ones.
STREAM = dict(emit_every_frames=12, decode_window_frames=80,
              first_chunk_emit_every=5, first_chunk_decode_window=48, first_chunk_frames=48)


class Engine:
    has_speed = False

    def __init__(self, argv, convert):
        ap = argparse.ArgumentParser(prog="tts.py --engine qwen3", allow_abbrev=False)
        ap.add_argument("--model", required=True, help="model directory or Hugging Face id of a Qwen3-TTS Base model")
        ap.add_argument("--ref-wav", required=True, help="a recording of the voice")
        ap.add_argument("--ref-text", help="the words spoken in --ref-wav; leave it out for a recording in another language")
        ap.add_argument("--language", default="Auto", help="language of the text: Auto, Chinese, English, ...")
        ap.add_argument("--device", default="cuda:0")
        ap.add_argument("--no-stream", action="store_true", help="with the streaming fork: synthesize each sentence whole")
        ap.add_argument("--no-compile", action="store_true",
                        help="with the streaming fork: no torch.compile. It loads faster, but it made audio slower than real time")
        a = ap.parse_args(argv)
        import torch
        from qwen_tts import Qwen3TTSModel

        self.model = Qwen3TTSModel.from_pretrained(a.model, device_map=a.device, dtype=torch.bfloat16)
        if a.ref_text:
            self.prompt = self.model.create_voice_clone_prompt(ref_audio=a.ref_wav, ref_text=convert(a.ref_text))
        else:
            self.prompt = self.model.create_voice_clone_prompt(ref_audio=a.ref_wav, x_vector_only_mode=True)
        self.language = a.language
        self.rate = 24000  # the 12 Hz speech tokenizer decodes at 24 kHz (measured; checked in say)
        self.streams = hasattr(self.model, "stream_generate_voice_clone") and not a.no_stream
        if self.streams and not a.no_compile:
            self.model.enable_streaming_optimizations(decode_window_frames=80, use_compile=True, compile_mode="reduce-overhead")
            # torch.compile compiles again for a longer text: the first long reply took about 2 s more. One long
            # text here makes that compile occur during the load, not in a reply.
            for _ in self.say("This is a longer text, so that the compile happens before the first reply.", 1.0):
                pass

    def say(self, text, speed):
        if self.streams:
            for chunk, rate in self.model.stream_generate_voice_clone(
                    text=text, language=self.language, voice_clone_prompt=self.prompt, **STREAM):
                assert rate == self.rate, rate
                yield np.asarray(chunk, dtype=np.float32).reshape(-1)
            return
        wavs, rate = self.model.generate_voice_clone(text=text, language=self.language, voice_clone_prompt=self.prompt)
        assert rate == self.rate, rate
        yield wavs[0].astype("float32")
