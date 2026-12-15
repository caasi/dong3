"""BlueMagpie-TTS engine for wingman's tts.py, conditioned on a speaker embedding.

The bundled `bluemagpie` engine passes the recording as raw reference tokens, which the model card
calls a research path: some sentences came out in another voice. This one uses the recommended path:
one window-averaged speaker embedding, with the stop settings of the model card.

With --prompt-text (the exact words of the recording), the model also continues from the recording, so it
keeps its tone. The recording must end in silence after the last of these words: an extra sound there makes
the model drop the first characters of each text.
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
        ap = argparse.ArgumentParser(prog="tts.py --engine bluemagpie_embed.py", allow_abbrev=False)
        ap.add_argument("--model", required=True)
        ap.add_argument("--reference-wav", required=True, help="a clean recording of one speaker, 3 s or more")
        ap.add_argument("--prompt-text", help="the exact words of --reference-wav: also copy its tone")
        ap.add_argument("--cfg", type=float, default=2.0)
        ap.add_argument("--timesteps", type=int, default=10)
        ap.add_argument("--stop-threshold", type=float, default=0.65)
        ap.add_argument("--stop-consecutive", type=int, default=2)
        ap.add_argument("--seed", type=int, help="fixed noise seed for every text")
        ap.add_argument("--device", default="cuda")
        ap.add_argument("--no-stream", action="store_true", help="make each sentence whole, and retry a bad result")
        a = ap.parse_args(argv)
        from transformers import PreTrainedTokenizerFast
        from bluemagpie import BlueMagpieModel, speaker_embedding_from_wav
        from bluemagpie.model import DEFAULT_MAX_CHARS

        self.max_chars = DEFAULT_MAX_CHARS

        # On the CPU: it runs once, and needs no GPU memory.
        voice = speaker_embedding_from_wav(a.reference_wav, window_sec=3.0, hop_sec=1.5, device="cpu")
        tok = PreTrainedTokenizerFast(tokenizer_file=os.path.join(a.model, "tokenizer.json"))
        # from_local reads the whole weight file into RAM next to the model, and WSL then writes to the swap
        # on the SSD. With mmap, the kernel can drop those pages instead.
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

    def say(self, text, speed):
        # The model splits a long text itself. Do it here, so that each part gets its own end check.
        parts = self.model._long_text_chunks(text, self.max_chars, {}) or [text]
        for i, part in enumerate(parts):
            if self.streams:
                audio = self.model.generate_streaming(target_text=part, max_chars=None, **self.kw)
            else:
                audio = [self.model.generate(target_text=part, max_chars=None, speed=speed, retry_badcase=True, **self.kw)]
            # 0.85: raw peaks go a little over full scale.
            yield from drop_stray_tail((c.squeeze().float().cpu().numpy() * 0.85 for c in audio), self.rate)
            if i + 1 < len(parts):
                yield self.model._chunk_pause(part, None).squeeze().numpy()
