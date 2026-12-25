# Backends

wingman uses two local HTTP backends: one for ASR (automatic speech recognition) and one for TTS (text-to-speech). A third backend is optional: the speaker check, which drops an utterance that is not the voice of the owner. The wingman server is the only client of each backend. The browser never connects to a backend. For this reason, a backend can listen on `127.0.0.1` and needs no TLS.

Any program that obeys the contract below can be a backend. wingman knows only the contract, not the model behind it. For TTS, wingman can also use a server with an OpenAI-compatible speech API directly (see "TTS with an OpenAI-compatible server"). The plugin includes a reference ASR backend in `backends/`, and example TTS servers in `examples/tts/`.

## Start and stop

The wingman daemon starts and stops the backends (see the README). The `command` of a backend in `config.json` is optional.

- When a session connects, the daemon starts each backend that has a `command` (`asr`, `tts` and `speaker`). It does not start a backend that answers on its URL. It also does not start a backend when a process with the exact command line runs: it uses that process.
- When the TTS backend has a `command` and does not answer yet, the daemon starts the ASR backend after the TTS backend answers, or after 120 s. An ASR backend that already runs or answers does not wait, and neither does a start with no `asr.command`, or an `asr.command` or a `tts.command` with a link to a missing file (README, "A venv lost its Python"). A restart of an ASR backend that ended by itself does not wait either. An ASR backend on vLLM measures the free GPU memory while it starts. It stops when a TTS model that loads at the same time takes that memory. The session does not wait: its start result says that the ASR backend starts later. Known limit: if the TTS backend stops answering while a session starts, the start of that session can wait for the TTS backend, at most 120 s. Known limit: the daemon does not wait for a TTS backend that already runs and does not answer yet, when `tts.command` has a link to a missing file. The ASR backend can then start while the TTS model loads.
- The daemon starts a backend in its own process group. The output goes to `asr.log`, `tts.log` or `speaker.log` in the data directory.
- When the daemon exits, it stops each process group whose command line is the `command` of a backend. This includes a backend that you started by hand with the same command line. A backend with a different command line continues to run.
- The daemon sends SIGTERM to the process group. If the group still runs after 5 seconds, the daemon sends SIGKILL.
- If a backend that the daemon started or uses ends by itself, the daemon starts it again after 2, 10, then 30 seconds. After 5 restarts in 5 minutes, it stops trying and the page shows an error. It does not watch a program with a different command line.
- The daemon checks the `url` of the `asr` and `tts` backends with a GET, and sends the state of both to each session when it changes: `off` (the daemon starts it now, for example the ASR backend while it waits for the TTS backend, or a reload runs), `starting` (the daemon started or adopted it, and the URL does not answer yet), `up` (the URL answers; any HTTP status counts) and `failed` (none of these: the daemon gave up after its restarts, the command did not start, or a backend that the daemon did not start stopped). It checks about every 2 seconds while a backend is not `up`, and every 30 seconds while both are. When a backend that the daemon started ends, the page shows it at once. A backend that the daemon did not start shows its end after up to 30 seconds. A backend can write each check to its log: vLLM writes an access line for each request, about 2,900 lines a day at 30 seconds. While one backend stays `failed`, the checks stay at 2 seconds, also for the other one. Note: a new daemon starts with both states `off`, and its first check gives the real state. When an ASR backend that wingman did not start already answers, or a daemon that restarted after a crash adopts running backends, the page goes from `off` to `up` and plays the DONE cue, although nothing new became ready. The page shows the state as two lamps (see the README, Lamps). The `speaker` backend has no state.
- A backend that cannot work any more must end with a non-zero exit code. Then the daemon can start it again. A backend that still answers HTTP but does nothing is not found.

### The port of a TTS backend

Give each TTS engine its own port. A reload that changes the engine and keeps the port can fail to bind for about 60 seconds. When the old backend stops, the kernel keeps each of its closed TCP connections for about 60 seconds. This state is TIME_WAIT. The new backend cannot bind next to these connections, unless both listening sockets set `SO_REUSEADDR`, or both set `SO_REUSEPORT`.

When the new engine has a different port, the new backend does not meet the TIME_WAIT connections of the old port. A reload sends the new URL to each session, so nothing else is necessary.

An author of a backend must set `SO_REUSEADDR` on the listening socket. `SO_REUSEPORT` alone does not help next to a socket that set only `SO_REUSEADDR`. The example server `examples/tts/tts.py` sets `SO_REUSEADDR`, because Python `http.server` does it by default (`allow_reuse_address` is `1`).

Known limit: two engines that share one port can fail to bind when they do not both set `SO_REUSEADDR` and do not both set `SO_REUSEPORT` (for example, one sets `SO_REUSEADDR` and the other sets `SO_REUSEPORT`). The second engine cannot bind for about 60 seconds after the first one stopped, until TIME_WAIT ends. This case does not occur when each engine has its own port. An engine that sets a reuse option (`SO_REUSEADDR` or `SO_REUSEPORT`) binds again at once on its own port, also next to its own TIME_WAIT sockets. An engine that sets none waits for the TIME_WAIT sockets (about 60 seconds). While the bind fails, the backend ends, and the daemon starts it again after 2, 10, then 30 seconds. If the backend keeps ending, the restart limit above applies: the daemon does not start the backend again, and the page shows an error with the path of the log. `tts.log` holds the failed binds.

## ASR contract

The configuration value `asr.url` is the full URL that wingman sends each utterance to. ASR has no session state: all sessions use the same backend.

| Request | Body | Response |
|---|---|---|
| `POST <asr_url>` | One utterance as a WAV file: 16 kHz, mono, 16-bit PCM | `200` with the text as `text/plain; charset=utf-8` |

- Each request holds one complete utterance. The page cuts the utterances (by the energy of the signal, or by push-to-talk).
- Optional header: `X-Wingman-Glossary`, on each ASR request, also on `/stream` and `/finish` of the streaming contract. Its value is a JSON list of strings, in the order that the README gives, encoded with `encodeURIComponent` (percent-encoding of the UTF-8 bytes). The list holds the words that the recognition must spell right. wingman sends no header when the list is empty. A backend can ignore the header: the contract does not need it. The header still counts toward the header limit of the HTTP server of the backend. A backend that uses it decodes the value (`urllib.parse.unquote`, then `json.loads`). Both reference backends use it.
- Any status other than `200` is an error. The page shows the error.
- An empty body in the response sends nothing to the session.

Example:

```bash
curl --data-binary @utterance.wav http://127.0.0.1:52148/
```

## Streaming ASR contract (optional)

With `asr.stream` in `config.json`, the page sends each utterance in pieces while you speak. wingman then sends each piece to the ASR backend, and shows the partial text on the page. The backend must then also obey this contract. It adds three paths to `asr.url`, without the last `/` of `asr.url`. `<id>` identifies one utterance. It contains only letters, digits and `-`.

| Request | Body | Response |
|---|---|---|
| `POST <asr_url>/stream?id=<id>` | One piece: 16 kHz, mono, 16-bit little-endian PCM, with no WAV header | `200` with the text of the utterance so far, as `text/plain; charset=utf-8` |
| `POST <asr_url>/finish?id=<id>` | The last piece, in the same format. It can be empty. | `200` with JSON: `{"text": "<final text>", "pieces": <the number of /stream requests of this id>}` |
| `POST <asr_url>/cancel?id=<id>` | none | `204`. Drop the utterance. |

- wingman sends the requests of one id one at a time, in order. Requests of different ids can come at the same time: all sessions use the same backend.
- The text of `/stream` is the guess so far. A later guess can change the earlier words. The text can be empty: the page then shows the line with no words.
- `/finish` ends the utterance. A `/finish` for an id that the backend does not know answers `{"text": "", "pieces": 0}`.
- The backend must drop an utterance when it gets no request for it for some time. The reference backend waits 30 seconds. When the page goes away, wingman sends `/cancel` after 30 seconds with no piece, but this request can be lost.
- The backend must still answer `POST <asr_url>` (the ASR contract above). wingman uses it as the fallback.

wingman compares `pieces` with the number of `/stream` requests that got a `200`. If the numbers are not the same, or a request fails, wingman sends the whole utterance as one WAV to `POST <asr_url>`. So a backend that lost the state of an utterance, for example after a restart, does not give a text with words missing. `timing.jsonl` gives the reason (README, Timing).

The page sends the pieces to wingman one request at a time, and each request waits until wingman has the answer of the backend. So the pieces arrive in order without numbers to sort, and wingman sends the final text only after the last partial text. This order was checked with a TLA+ model: `tools/wingman/tla/Stream.tla` in caasi/dong3.

## Speaker check contract (optional)

The configuration value `speaker.url` is the full URL of the check. Without `speaker`, wingman sends every utterance with text to the session, as before. With it, wingman sends each utterance that the ASR gave text for to this URL, after the ASR. The exception is an utterance that the page sends with `check=0` (the `CHECK` key in `MENU` is off): wingman does not send it, and it reaches the session.

| Request | Body | Response |
|---|---|---|
| `POST <speaker_url>?text=<ASR text>`, with the header `X-Wingman-Speaker: 1` | The same WAV file as for the ASR | `200` with JSON: `{"accept": true or false, "score": number or null, "state": "enrolling" or "checking"}` |
| The same, with `&ptt=1` | The same | The same. `ptt=1`: the owner held push-to-talk for this utterance. |

- `accept: false` drops the utterance: it does not reach the session. The page shows it as a dim line with the score, so that you can see a wrong drop. The text is under `show text`, closed.
- `score` and `state` go to `timing.jsonl`. `score` is `null` while the backend has no voiceprint yet.
- A status other than `200`, or no answer, lets the utterance through. The page shows an error. A lost check is better than lost words.
- The backend must refuse a request without the header `X-Wingman-Speaker: 1` (the reference backend answers `403`). A web page in a browser on this machine can send a POST to `127.0.0.1`, and could then reset the voiceprints or teach the backend another voice. A browser sends a custom header only after a CORS preflight, and the backend does not answer a preflight.
- The ASR text goes in the query. A request line of more than 64 KB is refused (`414` from Python `http.server`), which is about 7000 Chinese characters after percent-encoding. Not measured: an utterance with that much text is not expected. The check then fails open.
- The check has state: the voiceprints of the owner. All sessions use the same backend, so they share the voiceprints.

## TTS contract

The configuration value `tts.url` is the base URL. For this contract it must be an `http:` URL: the contract has no TLS, and wingman refuses another URL at start and at a reload. (With `tts.api` `"openai"`, `http:` and `https:` are permitted.) wingman adds the paths below. `<id>` is the session id: each wingman session has its own id, and the backend keeps the speech of each session apart.

| Request | Body | Response |
|---|---|---|
| `POST <tts_url>/say?s=<id>` | The text to speak, UTF-8 | `204`. Put the text in the queue of this session and speak it. |
| `POST <tts_url>/say?s=<id>&speed=<number>` | The same | The same, at this speech rate (1.0 is normal) |
| `GET <tts_url>/audio?s=<id>` | none | `200`, a stream that does not end: 16-bit little-endian PCM, 24 kHz, mono. Only the speech of this session. |
| `POST <tts_url>/stop?s=<id>` | none | `204`. Stop the current speech of this session and clear its queue. |
| `GET <tts_url>/voices` | none | Optional. `200` with JSON: `{"voices": [{"name": "...", "languages": ["English"]}]}`. The voices and the languages that this backend can speak. |

- Send the audio of a session only to the `GET /audio` streams of that session. Each open stream of the session gets the same audio. wingman opens one stream for each open page.
- `POST /stop` changes only its own session. The speech of other sessions continues.
- A request without `s` uses one shared default session.
- When there is nothing to say, send silence (zero samples) at least every 15 seconds. Without data, a proxy or a browser can close the stream. The page ignores blocks of silence.
- `POST /stop` is for barge-in: the user started to speak while the page played speech.
- wingman sends `/say` without `speed`. The backend uses its own default rate.
- When the answer to `/say` is not a `2xx` status, wingman takes the text as not spoken: the page shows an error line with the status.
- `GET /voices` is for `/wingman:reload`: the agent changes the voice or the language only within this list. Without it, `/wingman:reload` uses `tts.languages` of `config.json`. The example `tts.py` answers it with `--voice-name` and `--languages`.

Note: a backend that ignores `s` sends the speech of every session to every page. It works for one session at a time.

Example:

```bash
curl --no-buffer 'http://127.0.0.1:52145/audio?s=test' > speech.pcm &
curl --data 'Hello.' 'http://127.0.0.1:52145/say?s=test'
```

## TTS with an OpenAI-compatible server

Set `tts.api` to `"openai"` in `config.json` to use a server with an OpenAI-compatible speech API (`POST /v1/audio/speech`) directly. Then wingman does not use the TTS contract above, and you need no example TTS server.

wingman sends a reply in as few requests as its length permits, in order:

- A request is a part of the reply as it is, from the start of a sentence to the end of a sentence. A reply of one request goes to the server with no change, except the white space at its start and its end.
- A sentence ends at `。！？；!?;`, at a newline, or at `.` before white space. The closing quotes and brackets directly after such a mark belong to the sentence, as in `「好嗎？」` and `"Stop."`. A piece with no letter and no digit, for example the `!` of `?!`, is not a sentence of its own. It joins the sentence before it, or the sentence after it when it is the first piece: IndexTTS-2.5 makes about 1.3 s of sound for a request of `!`.
- Sentences fill a request up to 80 units. A Chinese, Japanese or Korean character is 1 unit, and another run of letters and digits is 2 units. This is about 40 English words or 80 Chinese characters.
- A request of less than 16 units then joins the request before it, or the request after it, when the two have at most 100 units. A request of a few words is said slowly.
- One sentence that is longer than these limits is a request of its own.
- Between two requests of one reply, wingman adds 0.5 s of silence. It sends the silence when a request ends, before the next request starts, so that the page has it before the next audio. When the next request then fails, the audio of the reply ends with this silence.
- A stop drops the requests that are not sent yet.

Known limit: a server can lose or change the end of a text that is too long for its model. With IndexTTS-2.5 behind index-tts-platform and one voice, one request with 81 English words (23.4 s of audio) came back with a word error rate of 0%, from a speech recognition of the audio. One request with 111 words lost words at its end (9%). One request with 199 words gave 34.6 s of audio, and the same text as 15 requests gave 69.7 s. With Chinese text, one request with 125 characters (21.7 s) had a character error rate of 3%, one with 155 characters (25.1 s) had 4%, and one with 192 characters (33.7 s) had 33%. So the limit of that model is about 25 s of audio. A request of 100 units is 100 Chinese characters or 50 English words, below that limit. One sentence that is too long for the model can still come out wrong, so the skill tells the agent to keep each sentence under about 40 words.

Known limit: the rule also finds the end of a sentence at a mark that does not end one: a `.` as in `Dr. Smith` or in the number of a list item (`1. First`), and a `!` or `?` of a quote in the middle of a sentence, as in `「好嗎？」她說`. When such a place is the end of a request, the pause of 0.5 s is there.

Known limit: the page sends a stop only while it has audio to play, which includes audio that it got and did not start yet. When the audio of the next request comes after the page has played all the audio that it has, speech of the user in that gap does not drop the other requests of the reply. The gap occurs when the first audio of a request comes later than the end of the audio of the request before it and the pause. Examples are a server that makes audio slower than the page plays it, and a server that sends no audio before the whole request is made, after a short request.

wingman does not send one request for each sentence. Measured with the same server: the pause between two sentences of one request was 0.5 to 1.1 s, and between two requests it was 0.14 s or less. A request of 1 to 8 words was said at 2.4 words for each second, and a request of 59 or 81 words at 3.5.

| Key | Meaning |
|---|---|
| `tts.api` | `"openai"`. Without this key, wingman uses the TTS contract above. |
| `tts.url` | Base URL of the server, for example `http://127.0.0.1:18251`. wingman adds `/v1/audio/speech`. |
| `tts.rate` | Sample rate of the PCM that the server sends. Default `24000` (the OpenAI API). IndexTTS-2.5 sends `22050`. |
| `tts.request` | Fixed fields of each request, as a JSON object, for example `{"model": "...", "voice": "...", "speed": 1.0}`. `"stream": null` leaves the `stream` field out, for a server that refuses it (speech.cpp, below). |
| `tts.ref_wav` | The full path of a recording of the voice. wingman does not expand `~` or a placeholder in it. wingman sends the recording as `ref_audio` with each request. `ref_audio` is a field of vLLM-Omni, not of the OpenAI API. `start` and a reload refuse a path that cannot be read or that is not a file. |
| `tts.gain_db` | Optional, only with `tts.api` `"openai"`: the TTS contract above ignores it. `start` and a reload refuse a value that is not a number from -60 to +40, also for the TTS contract. A gain in dB that wingman applies to the PCM of the server before the page plays it, for example `-6`. wingman clips each sample to 16 bits. Default `0`; `null` is the same as no key. The gain belongs to one recording: when `tts.ref_wav` changes, set the gain of the new recording, or remove the key. `bin/wingman-calibrate` finds it (README, "Calibrate a voice"). |
| `tts.wait` | Seconds to try again while the server refuses the connection. Default `900`. The server can load its model at the same time. |
| `tts.timeout` | Seconds to wait for the answer to a request, and for each chunk of it. Default `300`. |
| `tts.warm_up` | Texts that the session sends first, when it starts. Their audio is not played. Give one text for each language of the replies. |
| `tts.command` | Optional, as for each backend: the command that starts the server. |

`/wingman:reload` reads `GET /v1/audio/voices` when the server has it (vLLM-Omni has it). The list has no languages: give them in `tts.languages`. A new `tts.ref_wav` or a new voice in `tts.request` restarts nothing: each session makes a new speech client. A session makes a new speech client only when the `tts` object changed: a new recording at the same `tts.ref_wav` path is not read again. Give the new recording a new file name.

Each request asks for a raw PCM stream: `"stream": true`, `"stream_format": "audio"`, `"response_format": "pcm"`, and the text in `input`. These fields replace the same fields of `tts.request`, except `"stream": null`.

- Each session sends the requests of its replies one at a time, in order.
- The page plays the PCM at `tts.rate`. The browser converts the rate.
- A barge-in drops the texts of the replies in the queue of the session and closes the open request of a reply. The server sees the closed connection. The `tts.warm_up` texts stay in the queue.
- When nothing is sent for 15 seconds, the session sends 10 ms of silence to the page. This keeps the stream of the page open.
- These errors stop only the current reply: an HTTP error, a refused connection after `tts.wait`, no data for `tts.timeout` seconds, and a stream that the server closes before its end. The page shows the error one time, the session drops the other requests of that reply, and it sends the next reply.
- The session reads `tts.ref_wav` when it starts. A change of the file applies at the next start, or after `/wingman:reload` with a new path.
- When the wingman daemon starts again, the session uses the `tts` keys that the new daemon read from `config.json`. If they changed, the session reads `tts.ref_wav` again.

Note: each session sends its requests on its own. When two sessions speak at the same time, the server gets two requests at the same time. The delay in this case is not measured.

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
| `--prompt-tokens` | The most tokens of the glossary that go to the model as a prompt (`prompt_ids`). Default `90`. `0` sends no prompt. The backend keeps the longest prefix of the list whose prompt is at most this long. The last words are cut first. The prompt and the text share the 448 decoder positions of Whisper. In a test on a 46-minute file (2026-11-04), a prompt of 90 tokens worked and a prompt of 205 tokens made Breeze-ASR-25 stop early. For an utterance longer than 30 s, when `condition_on_prev_tokens` is off, transformers decodes each 30 s segment with the prompt in front. `asr.py` does not set it, so the generation config of the model decides. It is off for Breeze-ASR-25. |

```bash
python -I backends/asr.py --model openai/whisper-large-v3 --port 52148 --language en
```

## Reference streaming ASR backend: `backends/asr_qwen.py`

It keeps Qwen3-ASR loaded with vLLM, and obeys the ASR contract and the streaming ASR contract. Install `qwen-asr[vllm]`, `soundfile` and `numpy` in a Python environment. Install `opencc` only if you use `--opencc`. It needs a CUDA GPU.

| Argument | Meaning |
|---|---|
| `--model` | Model directory or Hugging Face id, for example `Qwen/Qwen3-ASR-1.7B` |
| `--port` | Port to listen on |
| `--host` | Address to listen on. Default `127.0.0.1` |
| `--language` | Qwen3-ASR language name, for example `Chinese`. Without it, the model detects the language, also in an utterance with two languages. |
| `--opencc` | OpenCC conversion for the text, for example `s2twp`. Qwen3-ASR writes Simplified Chinese. |
| `--chunk-sec` | The audio for one decode step of a stream, in seconds. Default `1.0`. Give the same length as `asr.stream.piece_ms`. |
| `--gpu-memory-utilization` | The part of the GPU memory that vLLM takes. Default `0.4` |
| `--idle-sec` | The backend drops an utterance with no request for this time. Default `30` |

```bash
python -I backends/asr_qwen.py --model Qwen/Qwen3-ASR-1.7B --port 52148 --opencc s2twp
```

The glossary goes to the model as its `context`, a text of the words with `, ` between them. A stream takes the glossary of its first piece.

Known limit: with `--language`, the text of a short utterance can have U+FFFD. qwen-asr 0.0.6 puts the text of the stream, without its last tokens, in the prompt of the last decode, and it keeps one token or more. The backend makes that text end between two characters (#179). With `--language`, the text can start with a character that is more than one token, and the one token that qwen-asr keeps is then a part of that character. With the tokenizer of Qwen3-ASR-1.7B, the texts `囉好的` (3 tokens) and `硷我们走吧` (5 tokens) gave this, and `囉嗦的人來了沒有` (7 tokens) did not. Without `--language`, the text starts with the word `language`, so this case does not occur.

Each decode step of a stream decodes all the audio of the utterance so far again. So a step takes more time as the utterance gets longer. Measured on an RTX 4060 Ti (16 GB), with 1-second pieces of 5, 10 and 20 seconds of audio: a step took 215 ms on average and 395 ms at most. The process used 6.6 GB of GPU memory, next to 7.4 GB that another process held. vLLM refused to start next to that 7.4 GB with `--gpu-memory-utilization` 0.3 to 0.45 and its default batch settings. The backend therefore sets `max_num_batched_tokens` to 2048 and turns off CUDA graphs (`enforce_eager`). Which of these two settings is necessary was not measured.

## Reference speaker check: `backends/speaker.py`

It compares each utterance with voiceprints of the owner. It uses sherpa-onnx and a speaker-embedding model, on the CPU. Install `numpy`, `soundfile` and `sherpa-onnx` in a Python environment. The reference model is CAM++ for Chinese and English, 28 MB: `3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx` from the `speaker-recongition-models` release of sherpa-onnx (the misspelling is in the name of the release).

| Argument | Meaning |
|---|---|
| `--model` | The speaker-embedding model (`.onnx`) |
| `--store` | The JSON file of the voiceprints. The backend writes it with mode 600. |
| `--port` | Port to listen on |
| `--host` | Address to listen on. Default `127.0.0.1` |
| `--threshold` | The lowest score that passes. Default 0.35 |
| `--threads` | CPU threads. Default 1 |

```bash
python -I backends/speaker.py --model 3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx \
  --store voiceprints.json --port 52150
```

How it learns the voice:

1. **Enrollment.** While there is no voiceprint, every utterance passes. An utterance is a candidate when the ASR gave text, the text is not a repeat loop (the same short text 5 times or more), and the audio is longer than 1.5 seconds. Of the first 8 candidates, the 5 that agree most with the others make the first voiceprint. Push-to-talk candidates are kept first.
2. **Check.** After that, an utterance passes when its score against one voiceprint is at the threshold or more. A push-to-talk utterance always passes.
3. **A new microphone.** A different microphone changes the voice too much for one voiceprint. When 3 push-to-talk candidates in a row fit every voiceprint badly (a score under 0.5, also when they pass), they make a new voiceprint. A push-to-talk candidate that fits well (0.5 or more) sets the count back to 0. An automatic cut never makes one, so that the voice of a guest is not learned. Thus, after you change the microphone, hold to talk for the first 3 sentences longer than 2 seconds. The backend keeps at most 4 voiceprints. When it needs a fifth, the one that matched least recently goes.
4. **Start again.** `curl --request POST --header 'X-Wingman-Speaker: 1' http://127.0.0.1:52150/reset` deletes the voiceprints, and the enrollment starts again.

The numbers come from a spike on the voice of the owner, through wingman (issue #120 of caasi/dong3): the owner scored 0.40 or more, and noise cuts with invented ASR text scored 0.25 or less. On recordings of other people (Common Voice), 1% of the other speakers scored 0.437 or more. So the check removes noise and the speech of a TV well, but it can let through a person whose voice is near yours. CPU time for one utterance was 19 ms for 1 second of audio, and 46 ms for 3 seconds.

A run of this backend on the same recordings, in time order, with push-to-talk for the first 3 utterances after each change of microphone: after the enrollment, 0 of 56 automatic cuts of the owner were dropped, and 0 of 8 noise cuts passed. The backend made 2 voiceprints, one for the headset and one for the iPhone. The owner scored 0.389 or more, the noise 0.247 or less. A run after the change to "3 in a row" gave the same: 0 of 56 dropped, and 2 voiceprints.

Note: a voiceprint identifies your voice. It does not contain your words. The backend keeps no audio.

## Example TTS servers: `examples/tts/`

These files are examples of a server that obeys the TTS contract. wingman does not need them: any server that obeys the contract works.

`tts.py` keeps one TTS engine loaded and speaks with one voice. It holds the parts of the contract that do not depend on the model: the HTTP requests, the queue of each session, `/stop`, and the silence that keeps a stream open. An engine is a small Python file that loads one model and makes the audio.

| Engine | Model | Streams | Clones from | Output |
|---|---|---|---|---|
| `cosyvoice` (default) | CosyVoice 3 | Yes | A recording and its transcript | 24 kHz |
| `bluemagpie` | BlueMagpie-TTS (Taiwanese Mandarin, Mandarin-English mixed) | Yes | A recording, and optionally its transcript | 48 kHz |
| `indextts` | IndexTTS-2.5 | No | A recording (voice), and a recording for the emotion | 22.05 kHz |
| `qwen3` | Qwen3-TTS Base | With the streaming fork | A recording, and optionally its transcript | 24 kHz |
| `openai-speech` | Any model behind a server with an OpenAI-compatible speech API, for example IndexTTS-2.5 with index-tts-platform | Yes | What the server accepts | What the server sends |

- `tts.py` converts the output of each engine to the 24 kHz of the contract.
- For an engine that does not stream, `tts.py` sends one sentence at a time. The first sentence plays when it is done, and `/stop` takes effect between two sentences.
- Before `tts.py` prints `ready`, it makes the engine say one short text. The first synthesis after a load is slow, and this step keeps that delay out of the first reply.

Run `tts.py` with the Python environment of the engine. Each model needs its own packages, so each engine has its own environment. Install the model with the steps of its repository.

### Arguments of `tts.py`

| Argument | Meaning |
|---|---|
| `--engine` | `cosyvoice` (default), `bluemagpie`, `indextts`, `qwen3`, `openai-speech`, or the path of your own engine file (see "Your own engine") |
| `--port` | Port to listen on |
| `--host` | Address to listen on. Default `127.0.0.1` |
| `--speed` | Default speech rate. Default `1.0`. The `qwen3` engine has no speech rate. The `bluemagpie` engine has one only with `--no-stream`, and the `openai-speech` engine has none with `--no-speed`. |
| `--opencc` | OpenCC conversion for all text before synthesis, for example `t2s` (Traditional to Simplified Chinese). An engine also converts its own text arguments: `--prompt-text` (`cosyvoice`), `--ref-text` (`qwen3`) and `--warm-up` (`openai-speech`). |

`tts.py` gives all other arguments to the engine. `tts.py --engine <name> --help` lists the arguments of `tts.py` and of the engine.

### `cosyvoice`

Use the Python environment of a CosyVoice checkout (`https://github.com/FunAudioLLM/CosyVoice`), and download a CosyVoice 3 model.

| Argument | Meaning |
|---|---|
| `--cosyvoice` | Path of the CosyVoice checkout |
| `--model` | Model directory, for example `Fun-CosyVoice3-0.5B` |
| `--prompt-wav` | A short recording of the voice to use, at most 30 seconds |
| `--prompt-text` | The words that are spoken in `--prompt-wav` |
| `--fp16` | Use half precision on the GPU |

```bash
python -I examples/tts/tts.py --cosyvoice ~/CosyVoice --model ~/models/Fun-CosyVoice3-0.5B \
  --prompt-wav ~/CosyVoice/asset/zero_shot_prompt.wav --prompt-text '希望你以后能够做的比我还好呦。' \
  --port 52145 --fp16
```

Note: with a prompt in a different language than the text (for example a Japanese prompt and Chinese text), CosyVoice zero-shot gave speech with wrong words. Use a prompt in the language of the replies.

### `bluemagpie`

Use a Python environment where the BlueMagpie-TTS checkout is installed with its speaker extra (`https://github.com/OpenFormosa/BlueMagpie-TTS`, `pip install -e ".[speaker]"`). The extra adds speechbrain and soundfile, which the engine needs to make the speaker embedding. The engine needs BlueMagpie-TTS commit `e2b4851` (2026-12-07) or later. With an older checkout, the engine stops at start with an `ImportError` (for example `ModuleNotFoundError` for `bluemagpie.long_text`). To update the checkout, run `git pull`, then the `pip install` command again. At the first start, speechbrain downloads the speaker encoder `speechbrain/spkrec-ecapa-voxceleb` from Hugging Face. The weights and the model card are at `https://huggingface.co/OpenFormosa/BlueMagpie-TTS`.

The engine makes one speaker embedding from the recording, and gives it to the model with the stop settings of the examples in that model card. The model card calls this "the recommended production path". The engine does not give the recording to the model as raw reference tokens, which the model card calls "a separately gated research backend". The GitHub README of BlueMagpie-TTS does not have these two quotes. Its table gives `0.5` and `1` as the API defaults of the stop settings, and recommends `0.65` and `2` for offline synthesis.

**Recommended setting.** Give `--prompt-text`, `--cfg 2.8` (the guidance strength) and a fixed `--seed`, with a recording that ends in silence after its last word. The steps to prepare the recording are below the table of arguments. The engine always gives the speaker embedding to the model. `--prompt-text` also gives the recording and its words, and the model then continues from the recording. With the speaker embedding only, the words are clear, but the speech copies the timbre of the voice only roughly. With `--prompt-text`, the speech also keeps the speaking style of the recording.

If the recording has no transcript, make one with an ASR model. If the recording cannot be cut to end in silence after a word, leave out `--prompt-text`. The engine then uses the speaker embedding only.

The author of the wingman `bluemagpie` engine measured the settings on one Taiwanese Mandarin recording of about 10 s, with 5 sentences and 3 seeds for each setting. The numbers come from one recording and few sentences, so use them as an indication only.

- Similarity: the cosine similarity of two speaker embeddings, one of the speech and one of the recording. A higher value is more similar. The same speaker model makes the embedding for the synthesis and for this score, so the score of "speaker embedding only" can be too high.
- CER: the character error rate of a Breeze-ASR-25 transcript of the speech.
- Pitch range: the pitch range of the recording itself is 5.9 semitones. With `--prompt-text`, the range is nearer to it, and the speech sounds less exaggerated.

| Setting | Similarity | CER | Pitch range |
|---|---|---|---|
| Speaker embedding only, `--cfg 2.2` or `2.8` | 0.52 to 0.53 | 0.3% to 0.5% | 10 to 11 semitones |
| `--prompt-text`, `--cfg 2.0` | 0.78 | 12.7% | 7.8 semitones |
| `--prompt-text`, `--cfg 2.8` | 0.76 | 10.4% | 7.4 semitones |
| `--prompt-text`, `--cfg 2.8`, recording cut to end in silence (5 sentences, 5 seeds) | not measured | about 2% | not measured |

In a listening test with another recording, which has music under the voice, the speech with the speaker embedding only did not sound like the speaker. The recommended setting did.

| Argument | Meaning |
|---|---|
| `--model` | Model directory with `config.json`, `tokenizer.json` and the weights |
| `--reference-wav` | A clean recording of one speaker, 3 seconds or more |
| `--prompt-text` | The exact words of the recording. Optional, and part of the recommended setting. With it, the model also continues from the recording, so the speech keeps the speaking style of the recording. The model card names two mutually exclusive modes, centroid-only and speaker-reference-audio-only, and this combination is neither. `scripts/generate_tts.py` of BlueMagpie-TTS uses it only to continue from generated audio, which the card calls experimental and off by default. The use of `--prompt-text` in this engine was measured on one recording. |
| `--cfg` | Guidance strength. Default `2.0`, as in the model card. The GitHub README suggests `2.0` to `2.8`. With `--prompt-text`, `2.8` gave a lower CER than `2.0` in the measurement above. |
| `--timesteps` | Sampling steps. Default `10`. More steps are slower. |
| `--stop-threshold`, `--stop-consecutive` | When the model stops. Defaults `0.65` and `2`, the offline default of the model card. The card describes a different policy for interactive use. |
| `--seed` | A fixed noise seed for each text. By default, the seed is not fixed. The recommended setting fixes it. |
| `--device` | Default `cuda` |
| `--no-stream` | Make each sentence whole. Then the engine retries a bad result and obeys `--speed`, but the speech starts later. |

With `--prompt-text`, the recording must end in silence after the last of these words. A sound after them can make the model drop the first characters of a text. In the measurement above, the recording had half a syllable after its last word. A cut before that sound decreased the CER from about 10% to about 2%.

To prepare the recording:

1. Find a pause after a word near the end of the recording. A pause is a part where the level is much lower than the speech. Do not cut inside a word. In the measurement above, the cut was at 10.40 s, and half a syllable started at 10.65 s.
2. Cut the recording in that pause, and fade out the last 30 ms. Keep 3 seconds or more. For a cut at 10.40 s:

   ```bash
   ffmpeg -i in.wav -af "atrim=0:10.40,afade=t=out:st=10.37:d=0.03" cut.wav
   ```

3. Transcribe the cut recording. Give that transcript to `--prompt-text`, not the transcript of the full recording.

The engine splits a long text as the model does, and it removes a short sound that the model sometimes starts after the last word and stops in the middle of. It loads the weights with `mmap`, so the weight file is not read into memory next to the model.

Note: the filter for that short sound cannot tell it from a real last word. A last word of 0.3 seconds or less, after a pause of about 0.12 seconds or more, is also removed when the part ends with less than 10 to 20 ms of silence after the word. The filter reads the audio in steps of 10 ms, so these limits are not exact. A part is one call of the model (`generate` or `generate_streaming`): the whole text, or one piece of a text that is longer than 80 characters after normalization. With one Chinese voice and the default settings, the filter removed sound from 4 of 24 short texts, and none of these sounds was a real word (checked with Breeze-ASR-25).

Note: the filter does not remove a short sound that comes after silence. The model sometimes makes such a sound after the last word: about 0.1 s long, after about 0.2 s of silence, with silence after it again. The filter keeps it, because the part does not stop in the middle of the sound. In a listening test of 5 texts with the default `--stop-consecutive 2`, one long text had this sound. With `--stop-consecutive 1`, that text did not have it. With `1`, the end of a short text such as 「好。」 sounded less natural, and the CER of 16 texts did not change (1.1% for both values). Thus the default stays `2`.

### `indextts`

Use the Python environment of an index-tts checkout (`https://github.com/index-tts/index-tts`), with its checkpoints in `<checkout>/checkpoints`.

| Argument | Meaning |
|---|---|
| `--index-tts` | Path of the index-tts checkout |
| `--speaker-wav` | A recording of the voice |
| `--emotion-wav` | A recording whose emotion to copy. Default: the `--speaker-wav` recording. |
| `--emotion-alpha` | Strength of the emotion, 0 to 1. Default `1.0`. |
| `--lang` | Language of the text, for example `ZH` or `EN`. Default `ZH`. |
| `--fp16` | Use half precision (bf16) on the GPU |

### `qwen3`

Use a Python environment with the `qwen-tts` package (`https://github.com/QwenLM/Qwen3-TTS`), and a Qwen3-TTS Base model, for example `Qwen/Qwen3-TTS-12Hz-1.7B-Base`. The upstream package does not stream.

For streaming, install the streaming fork in place of the package: `https://github.com/rekuenkdr/Qwen3-TTS-streaming`, with `transformers==4.57.3` (the fork accepts a newer version, but transformers 5.26 failed to import it). The engine finds the streaming function and uses it, with `torch.compile`. The compile makes the load slower: on the first load it took about 26 seconds.

| Argument | Meaning |
|---|---|
| `--model` | Model directory or Hugging Face id |
| `--ref-wav` | A recording of the voice |
| `--ref-text` | The words that are spoken in `--ref-wav`. With it, the engine also copies the way of speaking. Leave it out for a recording in a different language than the text. |
| `--language` | Language of the text: `Auto` (default), `Chinese`, `English`, and more |
| `--device` | Default `cuda:0` |
| `--no-stream` | With the streaming fork: make each sentence whole |
| `--no-compile` | With the streaming fork: do not use `torch.compile`. The load is faster, but the 1.7B model then made audio more slowly than real time. |

Note: without the streaming fork, or with `--no-compile`, the 1.7B model made audio more slowly than real time on the development machine. A reply of two sentences paused for about 2 seconds between the sentences.

Credits: the streaming code is by the authors of Qwen3-TTS-streaming, a fork of [Qwen3-TTS](https://github.com/QwenLM/Qwen3-TTS) by the Qwen team. Both forks use the Apache-2.0 license.

- [dffdeeq/Qwen3-TTS-streaming](https://github.com/dffdeeq/Qwen3-TTS-streaming) is the first version: streaming with voice cloning, and the `torch.compile` and CUDA graph optimization.
- [rekuenkdr/Qwen3-TTS-streaming](https://github.com/rekuenkdr/Qwen3-TTS-streaming) added the two-phase start, and fixes that stop a generation that does not end (more end tokens detected, and a repetition penalty).

### `openai-speech`

This engine loads no model. It sends each text, in as few requests as its length permits (the rule of "TTS with an OpenAI-compatible server"), to a TTS server with an OpenAI-compatible speech API, `POST /v1/audio/speech`, and streams back the PCM. wingman can also use such a server directly, with no `tts.py` (see "TTS with an OpenAI-compatible server"). This engine is an example of the TTS contract in front of such a server. It asks for a raw PCM stream (`"stream": true`, `"stream_format": "audio"`, `"response_format": "pcm"`). With `--extra '{"stream": null}'`, it sends no `stream` field. Any Python environment with numpy can run it.

| Argument | Meaning |
|---|---|
| `--url` | Base URL of the server, for example `http://127.0.0.1:18251` |
| `--rate` | Sample rate of the PCM that the server sends. Default `24000` (the OpenAI API). IndexTTS-2.5 sends `22050`. |
| `--model`, `--voice` | The `model` and `voice` fields of the request |
| `--ref-wav` | A recording of the voice. The engine sends it as `ref_audio` with each request. `ref_audio` is a field of vLLM-Omni, not of the OpenAI API. |
| `--extra` | More fields of the request, as a JSON object. `{"stream": null}` leaves the `stream` field out. |
| `--no-speed` | Do not send `speed`, for a server that accepts only 1.0 |
| `--timeout` | Seconds to wait for the answer to a request, and for each chunk of it. Default `300`. |
| `--wait` | Seconds to wait for the server to answer. Default `900`. The server can load its model at the same time. |
| `--warm-up` | A text to say before `ready`. Give one text for each language of the replies. |

After `/stop`, the engine closes the connection to the server. `tts.py` ends with exit code 1 in these cases: the server refuses the connection (it stopped, or it restarts), it closes the connection with no answer, or it sends no answer, or no next chunk of the audio, for `--timeout` seconds. The texts in the queue are lost. Then the wingman daemon starts `tts.py` again, and the engine waits for the server (`--wait`) and says the `--warm-up` texts again. An HTTP error, for example `500`, stops only that text.

Note: `/stop` takes effect when the server sends its next chunk. While the server sends nothing, `/stop` waits, and the speech of the other sessions waits too, for at most `--timeout` seconds. On the development machine this occurred only for the first text in a language after a start of the server, and the `--warm-up` texts make that wait occur before `ready`.

#### IndexTTS-2.5 with index-tts-platform

[index-tts-platform](https://github.com/yangohuang/index-tts-platform) serves IndexTTS-2.5 as a stream, with [vLLM](https://github.com/vllm-project/vllm) and [vLLM-Omni](https://github.com/vllm-project/vllm-omni). `examples/tts/index-tts-platform.sh` starts its server.

1. Clone index-tts-platform. Make its 2.5 environment with the steps in its `docs/DEPLOYMENT.md`. The environment is large: it was 9.5 GB on the development machine.
2. Download the [IndexTTS-2.5](https://huggingface.co/IndexTeam/IndexTTS-2.5) model.
3. Put the server in `config.json`. Then wingman talks to the server directly, and the wingman daemon starts and stops it. Use full paths: the daemon does not expand `~`.

   ```json
   "tts": {
     "api": "openai",
     "url": "http://127.0.0.1:18251",
     "rate": 22050,
     "ref_wav": "/home/me/voices/voice.wav",
     "warm_up": ["先暖身一下。", "Warming up."],
     "command": ["bash", "${CLAUDE_PLUGIN_ROOT}/examples/tts/index-tts-platform.sh", "/home/me/index-tts-platform",
                 "/home/me/index-tts-platform/envs/index-tts25/bin/python", "/home/me/models/IndexTTS-2.5"]
   }
   ```

4. If the default CUDA toolkit does not match the PyTorch build of the environment, add the port and the toolkit to `command`, for example `"18251", "/usr/local/cuda-13.0"`. Do not use `env` in `command`: `env` replaces itself with the next program, so the daemon does not find the command line of the server.

To start the server by hand, give the script the same arguments:

```bash
examples/tts/index-tts-platform.sh ~/index-tts-platform ~/index-tts-platform/envs/index-tts25/bin/python ~/models/IndexTTS-2.5
```

You can also put `tts.py` with this engine in front of the server:

```bash
python3 -I examples/tts/tts.py --port 52149 --engine openai-speech --url http://127.0.0.1:18251 --rate 22050 \
  --ref-wav voice.wav --warm-up '先暖身一下。' --warm-up 'Warming up.'
```

Then `tts.url` is `http://127.0.0.1:52149`, and the `command` of TTS is `tts.py`. So the wingman daemon does not start or stop the server. Start the server yourself, for example with a systemd unit. `tts.py` waits for it (`--wait`).

The script differs from `ttsctl.py start 2.5` of the platform in two ways:

- `ttsctl.py` asks for a `config.json` in the model directory. The IndexTTS-2.5 package has none, and vLLM-Omni loads the package without it.
- The GPU memory shares of the platform are for a 24 GB GPU. With them, a 16 GB GPU had no memory left for the KV cache of stage 0. The script uses 0.36 and 0.50 in place of 0.24 and 0.34: the same sizes in GB on a 16 GB GPU. The quality-segment profile of the platform uses 0.4 and 0.4, and the script replaces them with 0.36 and 0.50 too. The measurements below used these values. `STAGE0_GPU` and `STAGE1_GPU` change them.

The platform has two profiles. Give `--profile` as the first argument of the script to choose one:

| Profile | What it does | Measured on the development machine (RTX 4060 Ti 16 GB) |
|---|---|---|
| `streaming` (the default) | Sends audio while it decodes the start of a sentence again and again, and crossfades the parts. The platform says that this "can sound hollow or doubled". | First audio after about 0.8 s. The user heard a noise between words on one machine, and none on a phone. |
| `quality-segment` | Splits the text at the ends of sentences and decodes each part once, with no crossfade. | Three English sentences: first audio after 1.99 s, all of it after 3.95 s. Two Chinese sentences, one part: 3.32 s. The user heard no noise. |

For example, in `command`: `["bash", "${CLAUDE_PLUGIN_ROOT}/examples/tts/index-tts-platform.sh", "--profile", "quality-segment", "/home/me/index-tts-platform", ...]`. The script gives both profiles the same GPU shares, by the order of the stages in the deploy file. If a new version of the platform changes the shares in a deploy file, the script stops and shows the shares that it found: then the defaults are possibly wrong for that version.

Note: on the development machine, the first English text after the start took 40 seconds. The second took 0.8 seconds. For this reason, give a warm-up text in each language (`tts.warm_up`, or `--warm-up` of `tts.py`).

Credits: index-tts-platform is by yangohuang, under the Apache-2.0 license. It includes code of [IndexTTS](https://github.com/index-tts/index-tts) by the IndexTeam of bilibili, [index-tts-vllm](https://github.com/Ksuriuri/index-tts-vllm) by Ksuriuri, vLLM and vLLM-Omni. Each part keeps its own license (see `NOTICE` and `THIRD_PARTY.md` in index-tts-platform). The IndexTTS-2.5 model has its own license, the bilibili Model Use License Agreement.

#### Irodori-TTS with speech.cpp

[speech.cpp](https://github.com/nyosegawa/speech.cpp) serves [Irodori-TTS](https://github.com/Aratako/Irodori-TTS) with an OpenAI-compatible speech API. Irodori-TTS speaks Japanese in the voice of a reference recording. English also works, with a Japanese accent. `speech serve` makes each sentence and then sends its audio, so the first audio comes after the first sentence. This was tested with speech.cpp v0.12.0.

1. Build speech.cpp with the steps in its `docs/install.md`. On the development machine, the CUDA build worked: `cmake -S . -B build -DGGML_CUDA=ON -DCMAKE_CUDA_ARCHITECTURES=89 -DCMAKE_BUILD_TYPE=Release`. If `nvcc` is not in `PATH`, also give `-DCMAKE_CUDA_COMPILER=<CUDA toolkit>/bin/nvcc`. The speech.cpp documentation says that the CUDA build "builds, but is not checked or released".
2. Download the model: `speech pull irodori-tts`.
3. Make a voice file from a recording of the voice: `speech voice irodori-tts voice.wav /home/me/voices/me.voice.gguf`.
4. Put the server in `config.json`. Use full paths.

   ```json
   "tts": {
     "api": "openai",
     "url": "http://127.0.0.1:18252",
     "rate": 48000,
     "request": {"voice": "me", "stream": null},
     "command": ["/home/me/speech.cpp/build/speech", "serve", "irodori-tts", "--port", "18252", "--steps", "16",
                 "--add-voice", "me=/home/me/voices/me.voice.gguf"]
   }
   ```

5. For Japanese replies, set `language` to `"Japanese"`.

- `"stream": null` is necessary: speech.cpp refuses each field that it does not know, also `stream`.
- Do not set `tts.ref_wav`. speech.cpp refuses `ref_audio` too. The voice comes from `--add-voice`.
- Irodori-TTS sends 48 kHz audio.

Measured on the development machine (RTX 4060 Ti 16 GB), with a Japanese reference of 18.6 s:

| Model and steps | First audio | GPU memory |
|---|---|---|
| `irodori-tts`, `--steps 16` | 0.32 s | 2250 MiB |
| `irodori-tts`, 40 steps (the default) | 0.77 s | 2250 MiB |
| `irodori-tts-mf` (Irodori-TTS-v4.1-Small-MF, 4 steps) | 0.08 s | 2240 MiB |

- The server was ready 1.5 s after the start.
- Three Japanese test sentences, made two times each, were right with each setting, as Qwen3-ASR-1.7B heard them. The English test sentences had a word error rate of 13% to 16%.

Note: speech.cpp sees a barge-in only after it has made the sentence that it is working on. Then it stops. At 40 steps, the next text waited up to 0.5 s.

Credits: speech.cpp is by Sakasegawa, under the MIT license. Irodori-TTS is by Aratako, under the MIT license, with the ethical restrictions in its model card: do not clone the voice of a person without the consent of that person.

### Your own engine

An engine is a Python file with a class `Engine`:

```python
class Engine:
    streams = True      # False: tts.py sends one sentence at a time
    has_speed = True    # False: tts.py says that --speed is ignored

    def __init__(self, argv, convert):
        # argv: the arguments that tts.py does not know. convert: the --opencc function, or str.
        # Parse argv, load the model, and set self.rate to the sample rate of say().
        ...

    def say(self, text, speed):
        # Yield blocks of float32 mono samples, from -1 to 1, at self.rate.
        ...
```

Give the path of the file to `--engine`. When the engine cannot work any more, for example when the server behind it is gone, raise `ttslib.EngineLost`: `tts.py` then ends with exit code 1, and the daemon starts it again. Any other exception in `say` stops only that piece: one sentence for an engine that does not stream, the whole text for an engine that streams. `tts.py` writes the error to its log and continues.

### The voice

wingman includes no voice file. You choose the voice:

- **The upstream example.** The CosyVoice repository has an example prompt, `asset/zero_shot_prompt.wav`. Its transcript is `希望你以后能够做的比我还好呦。` (from `example.py` in that repository). The repository gives no clear license for this recording, so wingman does not copy it.
- **Your own voice.** Record 5 to 15 seconds of clear speech in a quiet room. Write down the exact words. Give the file to `--prompt-wav` and the words to `--prompt-text`.
- **Any other voice.** Any recording that you have the right to use works. To change the voice or the engine, change the `tts.command` in `config.json`. Then restart the backend.

## Measured on the development machine

The first three items come from the spike that this plugin started from. The table of TTS engines was measured later, on the date that its item gives. Other machines give other numbers.

- ASR on the GPU, with Breeze-ASR-25 (a Whisper-family model) in fp16: an utterance of 1 to 3 seconds took 0.33 to 0.80 seconds. A clip of 4 seconds took about 1.2 seconds. On the CPU, one utterance took about 40 seconds.
- TTS with fp16 and a loaded model: the first audio chunk came after about 2 to 4 seconds.
- GPU memory: about 4.7 GB for CosyVoice and 4.8 GB for Breeze-ASR-25.
- TTS engines through `tts.py`, measured on 2026-12-04 with an RTX 4060 Ti (16 GB), a warm model and a Chinese reply of two sentences:

  | Engine | First audio | GPU memory |
  |---|---|---|
  | `cosyvoice` (fp16) | 1.8 to 3.3 s | about 4.7 GB |
  | `bluemagpie` (streaming, speaker embedding; measured on 2026-12-16) | 0.2 s | about 5.0 GB |
  | `indextts` (fp16) | 3.3 s | about 5.5 GB |
  | `qwen3` (1.7B, `qwen-tts`) | 5.8 s, then a pause of about 2 s between the sentences | about 4.9 GB |
  | `qwen3` (1.7B, streaming fork) | 0.4 s, about 1 s of audio every 0.7 s | about 4.5 GB |
  | `openai-speech` with index-tts-platform (IndexTTS-2.5) | 0.8 s, about real time | about 7.6 GB |
