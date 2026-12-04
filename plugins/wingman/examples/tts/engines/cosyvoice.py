"""CosyVoice 3, zero-shot: clones the voice of one prompt recording and its transcript.

Run tts.py with the Python environment of a CosyVoice checkout (https://github.com/FunAudioLLM/CosyVoice).
"""
import argparse
import os
import sys


class Engine:
    streams = True

    def __init__(self, argv, convert):
        ap = argparse.ArgumentParser(prog="tts.py --engine cosyvoice", allow_abbrev=False)
        ap.add_argument("--cosyvoice", required=True, help="path of the CosyVoice checkout")
        ap.add_argument("--model", required=True, help="model directory, for example Fun-CosyVoice3-0.5B")
        ap.add_argument("--prompt-wav", required=True, help="a short recording of the voice to use")
        ap.add_argument("--prompt-text", required=True, help="the words spoken in --prompt-wav")
        ap.add_argument("--fp16", action="store_true", help="half precision on the GPU")
        a = ap.parse_args(argv)
        checkout = os.path.abspath(a.cosyvoice)
        sys.path[:0] = [checkout, os.path.join(checkout, "third_party", "Matcha-TTS")]
        from cosyvoice.cli.cosyvoice import AutoModel  # needs the sys.path above

        self.model = AutoModel(model_dir=a.model, fp16=a.fp16)
        # CosyVoice 3 expects this system prompt in front of the prompt transcript.
        assert self.model.add_zero_shot_spk("You are a helpful assistant.<|endofprompt|>" + convert(a.prompt_text), a.prompt_wav, "v")
        self.rate = self.model.sample_rate

    def say(self, text, speed):
        for out in self.model.inference_zero_shot(text, "", "", zero_shot_spk_id="v", stream=True, speed=speed):
            yield out["tts_speech"].squeeze(0).float().numpy()
