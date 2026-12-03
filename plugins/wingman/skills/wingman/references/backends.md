# Backends

wingman uses two local HTTP backends: one for ASR (automatic speech recognition) and one for TTS (text-to-speech). The wingman server is the only client of each backend. The browser never connects to a backend. For this reason, a backend can listen on `127.0.0.1` and needs no TLS.

Any program that obeys the contract below can be a backend. The plugin includes one reference backend of each kind in `backends/`.

## Start and stop

The wingman daemon starts and stops the backends (see the README). The `command` of a backend in `config.json` is optional.

- When a session connects, the daemon starts each backend that has a `command`. It does not start a backend that answers on its URL. It also does not start a backend when a process with the exact command line runs: it uses that process.
- The daemon starts a backend in its own process group. The output goes to `asr.log` or `tts.log` in the data directory.
- When the daemon exits, it stops each process group whose command line is the `command` of a backend. This includes a backend that you started by hand with the same command line. A backend with a different command line continues to run.
- The daemon sends SIGTERM to the process group. If the group still runs after 5 seconds, the daemon sends SIGKILL.
- If a backend that the daemon started or uses ends by itself, the daemon starts it again after 2, 10, then 30 seconds. After 5 starts in 5 minutes, it stops trying and the page shows an error. It does not watch a program with a different command line.
- A backend that cannot work any more must end with a non-zero exit code. Then the daemon can start it again. A backend that still answers HTTP but does nothing is not found.

## ASR contract

The configuration value `asr.url` is the full URL that wingman sends each utterance to. ASR has no session state: all sessions use the same backend.

| Request | Body | Response |
|---|---|---|
| `POST <asr_url>` | One utterance as a WAV file: 16 kHz, mono, 16-bit PCM | `200` with the text as `text/plain; charset=utf-8` |

- Each request holds one complete utterance. The page cuts the utterances (by the energy of the signal, or by push-to-talk).
- Any status other than `200` is an error. The page shows the error.
- An empty body in the response sends nothing to the session.

Example:

```bash
curl --data-binary @utterance.wav http://127.0.0.1:52148/
```

## TTS contract

The configuration value `tts.url` is the base URL. wingman adds the paths below. `<id>` is the session id: each wingman session has its own id, and the backend keeps the speech of each session apart.

| Request | Body | Response |
|---|---|---|
| `POST <tts_url>/say?s=<id>` | The text to speak, UTF-8 | `204`. Put the text in the queue of this session and speak it. |
| `POST <tts_url>/say?s=<id>&speed=<number>` | The same | The same, at this speech rate (1.0 is normal) |
| `GET <tts_url>/audio?s=<id>` | none | `200`, a stream that does not end: 16-bit little-endian PCM, 24 kHz, mono. Only the speech of this session. |
| `POST <tts_url>/stop?s=<id>` | none | `204`. Stop the current speech of this session and clear its queue. |

- Send the audio of a session only to the `GET /audio` streams of that session. Each open stream of the session gets the same audio. wingman opens one stream for each open page.
- `POST /stop` changes only its own session. The speech of other sessions continues.
- A request without `s` uses one shared default session.
- When there is nothing to say, send silence (zero samples) at least every 15 seconds. Without data, a proxy or a browser can close the stream. The page ignores blocks of silence.
- `POST /stop` is for barge-in: the user started to speak while the page played speech.
- wingman sends `/say` without `speed`. The backend uses its own default rate.

Note: a backend that ignores `s` sends the speech of every session to every page. It works for one session at a time.

Example:

```bash
curl --no-buffer 'http://127.0.0.1:52145/audio?s=test' > speech.pcm &
curl --data 'Hello.' 'http://127.0.0.1:52145/say?s=test'
```

## Reference ASR backend: `backends/asr.py`

It keeps a Whisper-family model loaded with Hugging Face Transformers. Install `torch`, `transformers` and `soundfile` in a Python environment. Install `opencc` only if you use `--opencc`.

| Argument | Meaning |
|---|---|
| `--model` | Model directory or Hugging Face id, for example `openai/whisper-large-v3` |
| `--port` | Port to listen on |
| `--host` | Address to listen on. Default `127.0.0.1` |
| `--device` | `cuda` (default), `mps` (Apple Silicon) or `cpu`. `mps` is not measured: if it fails, use `cpu`. On a CPU, recognition is slow. |
| `--language` | Whisper language code, for example `en` or `zh`. Without it, the model detects the language. Detection on short clips can give the wrong language. |
| `--opencc` | OpenCC conversion for the text, for example `s2twp` (Simplified Chinese to Taiwan Traditional Chinese) |

```bash
python -I backends/asr.py --model openai/whisper-large-v3 --port 52148 --language en
```

## Reference TTS backend: `backends/tts.py`

It keeps CosyVoice 3 loaded and speaks with the voice of one prompt recording (zero-shot voice cloning). Run it with the Python environment of a CosyVoice checkout (`https://github.com/FunAudioLLM/CosyVoice`). Follow the install steps of that repository, and download a CosyVoice 3 model.

| Argument | Meaning |
|---|---|
| `--cosyvoice` | Path of the CosyVoice checkout |
| `--model` | Model directory, for example `Fun-CosyVoice3-0.5B` |
| `--prompt-wav` | A short recording of the voice to use |
| `--prompt-text` | The words that are spoken in `--prompt-wav` |
| `--port` | Port to listen on |
| `--host` | Address to listen on. Default `127.0.0.1` |
| `--speed` | Default speech rate. Default `1.0` |
| `--fp16` | Use half precision on the GPU |
| `--opencc` | OpenCC conversion for all text before synthesis, for example `t2s` (Traditional to Simplified Chinese) |

```bash
python -I backends/tts.py --cosyvoice ~/CosyVoice --model ~/models/Fun-CosyVoice3-0.5B \
  --prompt-wav ~/CosyVoice/asset/zero_shot_prompt.wav --prompt-text '希望你以后能够做的比我还好呦。' \
  --port 52145 --fp16
```

### The voice

wingman includes no voice file. You choose the voice:

- **The upstream example.** The CosyVoice repository has an example prompt, `asset/zero_shot_prompt.wav`. Its transcript is `希望你以后能够做的比我还好呦。` (from `example.py` in that repository). The repository gives no clear license for this recording, so wingman does not copy it.
- **Your own voice.** Record 5 to 15 seconds of clear speech in a quiet room. Write down the exact words. Give the file to `--prompt-wav` and the words to `--prompt-text`.
- **Any other voice.** Any recording that you have the right to use works. To change the voice, restart the backend with a different prompt.

## Measured on the development machine

These numbers come from the spike that this plugin started from. Other machines give other numbers.

- ASR on the GPU, with Breeze-ASR-25 (a Whisper-family model) in fp16: an utterance of 1 to 3 seconds took 0.33 to 0.80 seconds. A clip of 4 seconds took about 1.2 seconds. On the CPU, one utterance took about 40 seconds.
- TTS with fp16 and a loaded model: the first audio chunk came after about 2 to 4 seconds.
- GPU memory: about 4.7 GB for CosyVoice and 4.8 GB for Breeze-ASR-25.
