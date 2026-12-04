"""IndexTTS-2.5: clones the voice of one recording, and takes the emotion from the same or another
recording. It needs no transcript. It gives no audio before a whole sentence is done.

Run tts.py with the Python environment of an index-tts checkout (https://github.com/index-tts/index-tts),
with its checkpoints in <checkout>/checkpoints. Output is 22.05 kHz.
"""
import argparse
import os
import sys


class Engine:
    streams = False

    def __init__(self, argv, convert):
        ap = argparse.ArgumentParser(prog="tts.py --engine indextts", allow_abbrev=False)
        ap.add_argument("--index-tts", required=True, help="path of the index-tts checkout")
        ap.add_argument("--speaker-wav", required=True, help="a recording of the voice")
        ap.add_argument("--emotion-wav", help="a recording whose emotion to copy; default: --speaker-wav")
        ap.add_argument("--emotion-alpha", type=float, default=1.0, help="strength of the emotion, 0 to 1")
        ap.add_argument("--lang", default="ZH", help="language of the text: ZH, EN, ...")
        ap.add_argument("--fp16", action="store_true", help="half precision (bf16) on the GPU")
        a = ap.parse_args(argv)
        root = os.path.abspath(a.index_tts)
        sys.path.insert(0, root)
        from indextts.infer_v2_5 import IndexTTS2

        ck = os.path.join(root, "checkpoints")
        self.model = IndexTTS2(cfg_path=os.path.join(ck, "config.yaml"), model_dir=ck, use_bf16=a.fp16)
        self.rate = 22050
        self.kw = {"spk_audio_prompt": os.path.abspath(a.speaker_wav),
                   "emo_audio_prompt": os.path.abspath(a.emotion_wav or a.speaker_wav),
                   "emo_alpha": a.emotion_alpha, "lang": a.lang}

    def say(self, text, speed):
        # duration_factor scales the length of the speech, so a faster rate is a smaller factor.
        out = self.model.infer(text=text, output_path=None, duration_factor=1 / speed, **self.kw)
        if out is None:
            raise RuntimeError("IndexTTS gave no audio")
        rate, pcm = out
        assert rate == self.rate, rate
        yield pcm.reshape(-1).astype("float32") / 32768
