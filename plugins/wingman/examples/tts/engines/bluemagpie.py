"""BlueMagpie-TTS (Taiwanese Mandarin and Mandarin-English code-switching), conditioned on a speaker
embedding: one window-averaged embedding of the recording, with the stop settings of the examples in the
Hugging Face model card (https://huggingface.co/OpenFormosa/BlueMagpie-TTS). That card calls this "the
recommended production path". Raw reference tokens (`reference_wav_path`) are "a separately gated research
backend": with them, some sentences came out in another voice.

With --prompt-text (the exact words of the recording), the model also continues from the recording, so it
keeps its tone. The card names two mutually exclusive modes, centroid-only and speaker-reference-audio-only,
and this combination is neither. scripts/generate_tts.py of BlueMagpie uses it only to continue from generated
audio, which the card calls experimental and off by default. This engine's use of --prompt-text was measured
on one recording. The recording must end in silence after the last of these words: an extra sound there makes
the model drop the first characters of each text.

Run tts.py with a Python environment where the BlueMagpie-TTS checkout is installed with its speaker extra
(https://github.com/OpenFormosa/BlueMagpie-TTS, `pip install -e ".[speaker]"`, which adds speechbrain and
soundfile). It needs BlueMagpie-TTS e2b4851 (2026-12-07) or later: an older checkout fails at start with an
ImportError (for example ModuleNotFoundError for bluemagpie.long_text). To update, run `git pull`, then the
pip install again. At the first start, speechbrain downloads the speaker encoder
speechbrain/spkrec-ecapa-voxceleb from Hugging Face. The weights of the model are on the card page. Output is
48 kHz.
"""
import argparse
import os

import numpy as np


def drop_stray_tail(blocks, rate, gap=0.12, longest=0.3, floor=0.001):
    """Pass the audio on, without a stray sound at its end.

    After the last word, the model sometimes starts one more sound and stops in the middle of it. A real
    ending is followed by silence, so a short sound that comes after a pause and is cut by the end of the
    audio is dropped. Only the audio after a pause waits here, for `longest` seconds at most.
    """
    n = rate // 100  # 10 ms
    held, rest = [], np.zeros(0, np.float32)
    quiet, spoke, waiting = 0, False, False
    for block in blocks:
        rest = np.concatenate([rest, np.atleast_1d(block)])
        out = []
        while len(rest) >= n:
            piece, rest = rest[:n], rest[n:]
            if np.sqrt(np.mean(piece ** 2)) < floor:
                out += held  # the sound before this silence ended by itself
                held, waiting = [], False
                quiet += 1
                out.append(piece)
                continue
            if spoke and quiet * 0.01 >= gap:
                waiting = True
            quiet, spoke = 0, True
            if waiting:
                held.append(piece)
                if len(held) * 0.01 > longest:
                    out += held
                    held, waiting = [], False
            else:
                out.append(piece)
        if out:
            yield np.concatenate(out)
    if not waiting and len(rest):
        yield rest


class Engine:
    def __init__(self, argv, convert):
        ap = argparse.ArgumentParser(prog="tts.py --engine bluemagpie", allow_abbrev=False)
        ap.add_argument("--model", required=True, help="model directory with config.json, tokenizer.json and the weights")
        ap.add_argument("--reference-wav", required=True, help="a clean recording of one speaker, 3 s or more")
        ap.add_argument("--prompt-text", help="the exact words of --reference-wav: also copy its tone")
        ap.add_argument("--cfg", type=float, default=2.0,
                        help="guidance strength; the Hugging Face card uses 2.0, the GitHub README suggests 2.0 to 2.8")
        ap.add_argument("--timesteps", type=int, default=10, help="sampling steps: more is slower and usually better")
        ap.add_argument("--stop-threshold", type=float, default=0.65,
                        help="end of speech when the stop score reaches this (the offline default of the card)")
        ap.add_argument("--stop-consecutive", type=int, default=2,
                        help="number of steps in a row that must reach --stop-threshold (the offline default of the card)")
        ap.add_argument("--seed", type=int, help="fixed noise seed for every text")
        ap.add_argument("--device", default="cuda")
        # Streaming has no retry of a bad result and no speech rate (BlueMagpie raises on speed != 1 there).
        ap.add_argument("--no-stream", action="store_true",
                        help="synthesize each sentence whole: retries a bad result and obeys --speed, but starts later")
        a = ap.parse_args(argv)
        from transformers import PreTrainedTokenizerFast
        from bluemagpie import BlueMagpieModel, speaker_embedding_from_wav
        from bluemagpie.long_text import punctuation_pause_seconds, split_text_for_tts
        from bluemagpie.model import DEFAULT_MAX_CHARS
        from bluemagpie.text_normalization import normalize_tts_text

        self.max_chars = DEFAULT_MAX_CHARS
        self.split, self.pause, self.normalize = split_text_for_tts, punctuation_pause_seconds, normalize_tts_text

        # On the CPU: it runs once, and needs no GPU memory. The two limits are the defaults of
        # scripts/generate_tts.py of BlueMagpie: a long recording gives at most 12 windows and 12 s of full clip.
        voice = speaker_embedding_from_wav(a.reference_wav, window_sec=3.0, hop_sec=1.5, max_windows=12,
                                           full_clip_max_seconds=12.0, device="cpu")
        tok = PreTrainedTokenizerFast(tokenizer_file=os.path.join(a.model, "tokenizer.json"))
        # from_local reads the whole weight file into RAM next to the model, and WSL then writes to the swap
        # on the SSD. With mmap, the kernel can drop those pages instead. This works only while from_local
        # calls torch.load through the module (BlueMagpie 1aef357). If BlueMagpie changes to safetensors or
        # to `from torch import load`, the load uses RAM again, with no error.
        import functools
        import torch
        load, torch.load = torch.load, functools.partial(torch.load, mmap=True)
        try:
            self.model = BlueMagpieModel.from_local(a.model, tokenizer=tok, training=False, device=a.device)
        finally:
            torch.load = load
        self.rate = self.model.sample_rate
        self.streams, self.has_speed = not a.no_stream, a.no_stream
        self.kw = {"speaker_centroid": voice, "cfg_value": a.cfg, "inference_timesteps": a.timesteps,
                   "stop_threshold": a.stop_threshold, "stop_consecutive": a.stop_consecutive,
                   "generation_seed": a.seed}
        if a.prompt_text:
            self.kw.update(prompt_wav_path=a.reference_wav, prompt_text=convert(a.prompt_text))

    def parts(self, text):
        # The same split as generate() of the model (_long_text_chunks, BlueMagpie 1aef357), from the public
        # functions of bluemagpie.long_text, not from its private methods.
        norm = self.normalize(text)
        if len(norm) <= self.max_chars:
            return [text]
        chunks = [c for c in self.split(norm, self.max_chars) if c.strip()]
        return chunks if len(chunks) > 1 else [text]

    def say(self, text, speed):
        # The model splits a long text itself. Do it here, so that each part gets its own end check.
        # With --no-stream, each part gets the speech rate and the pause between parts does not; generate() of
        # the model changes the rate of the joined audio, pauses too.
        parts = self.parts(text)
        for i, part in enumerate(parts):
            if self.streams:
                audio = self.model.generate_streaming(target_text=part, max_chars=None, **self.kw)
            else:
                audio = [self.model.generate(target_text=part, max_chars=None, speed=speed, retry_badcase=True, **self.kw)]
            # 0.85: raw peaks go a little over full scale.
            yield from drop_stray_tail((c.squeeze().float().cpu().numpy() * 0.85 for c in audio), self.rate)
            if i + 1 < len(parts):
                yield np.zeros(int(round(self.pause(part, 0.25) * self.rate)), np.float32)
