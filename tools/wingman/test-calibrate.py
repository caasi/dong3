#!/usr/bin/env python3
"""Checks plugins/wingman/bin/wingman-calibrate against a fake TTS server:
- a reference that makes the output clip is lowered in steps of 3 dB until the output does not clip,
  and --write gets the lowered reference;
- gain_db brings the median output to the target, or stops at a true peak of -1 dBTP;
- a quiet reference is not changed, and the result names the original file;
- --write refuses the path of the reference, an existing file and a missing folder, before the first request;
- a reference that must be lowered needs --write: without it the script stops and gives no JSON;
- gain_db never takes the true peak above -1 dBTP, also with the peak that ffmpeg rounds to 0.1 dB;
- a short reference, a file that is not a wav, a server that is down and a silent output end with a one-line
  message, not a traceback;
- --config gives the url, the rate and the request fields of tts, the script asks for a PCM stream, and
  "stream": null leaves the field out;
- --rounds 0 lowers nothing, and --write then writes no file;
- a --write folder that cannot be written is refused before the first request;
- the stop rule follows the median clipped count: one text of three that clips does not lower the reference,
  the highest peak sets gain_db when the peak holds it, and the loudness is the median take;
- --takes 2 sends each text twice;
- a clip on the negative half of the wave counts;
- a take too short for a loudness (0.4 s) stops the script and names its text; --config gives the rate;
- gain_for() keeps the true peak at -1 dBTP or below also when the target, not the peak, sets the gain;
- these errors end with a line that names the problem, not a traceback: a missing reference, a bad --config,
  a missing ffmpeg, --takes 0, --rounds -1, --target nan, a --url without http://, a bad rate, a bad shape of
  tts, a tts.url that is missing or not text, a url that does not parse, a damaged wav file, a reference below
  8000 Hz, an HTTP error, a body cut before its end; argparse names the kind of value it wants;
- a gain_db outside -60 to +40 dB, which wingman refuses, stops the script with no JSON; gain_db is never -0.0;
- the stop for a missing --write does not claim a clean output when the output still clips;
- --rounds ends the lowering, with a warning that the output still clips;
- no "held" note when the target, not the peak, sets gain_db;
- the warnings: a long reference, a noisy reference, a reference that does not end in silence.
The fake server answers with a 440 Hz tone. Its amplitude grows with the level of the reference,
but not in proportion, and it clips at full scale, as a model that clips in its decoder does.
Needs ffmpeg. Usage: python3 -I tools/wingman/test-calibrate.py
"""
import base64, importlib.machinery, importlib.util, io, json, math, os, subprocess, sys, tempfile, threading, urllib.request, wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[2] / "plugins/wingman/bin/wingman-calibrate"
RATE = 22050


def rms_of(wav_bytes):
    w = wave.open(io.BytesIO(wav_bytes))
    raw = w.readframes(w.getnframes())
    xs = [int.from_bytes(raw[i:i + 2], "little", signed=True) / 32768 for i in range(0, len(raw), 2)]
    return math.sqrt(sum(x * x for x in xs) / len(xs))


REQUESTS = []


class Fake(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        REQUESTS.append(body)
        if body["input"] == "cut":  # the body ends before its Content-Length
            self.send_response(200)
            self.send_header("Content-Length", "100000")
            self.end_headers()
            self.wfile.write(bytes(200))
            self.wfile.flush()
            self.connection.close()
            return
        if body["input"] == "refused":
            self.send_response(422)
            self.send_header("Content-Length", "13")
            self.end_headers()
            self.wfile.write(b"no ref_audio.")
            return
        ref = base64.b64decode(body["ref_audio"].split(",", 1)[1])
        amp = 0.0 if body["input"] == "silent" else 4.0 * rms_of(ref) ** 0.7  # not in proportion to the reference level
        if body["input"] == "hot":
            amp *= 20  # this text clips at any level of a quiet reference
        if body["input"] == "soft":
            amp *= 0.5
        low = 20 * amp if body["input"] == "neg" else amp  # "neg" clips on the negative half only
        pcm = bytearray()
        # "short": 0.3 s, too short for a loudness. "edge": 0.42 s at RATE, but 0.386 s at the wrong rate.
        length = {"short": RATE * 3 // 10, "edge": RATE * 42 // 100}.get(body["input"], RATE)
        for n in range(length):
            s = math.sin(2 * math.pi * 440 * n / RATE)
            x = max(-32767, min(32767, round((amp if s >= 0 else low) * 32767 * s)))
            pcm += x.to_bytes(2, "little", signed=True)
        self.send_response(200)
        self.send_header("Content-Length", str(len(pcm)))
        self.end_headers()
        self.wfile.write(bytes(pcm))

    def log_message(self, *args):
        pass


def write_wav(path, seconds, level, noise=0.0, silent_end=True):
    """Tone bursts of a level (linear peak), with silence between them and optional white noise."""
    import random
    rnd = random.Random(1)
    w = wave.open(str(path), "wb")
    w.setnchannels(1), w.setsampwidth(2), w.setframerate(24000)
    frames = bytearray()
    for n in range(int(24000 * seconds)):
        on = (n // 12000) % 2 == 0 and (n < 24000 * seconds - 4800 or not silent_end)  # 0.5 s on, 0.5 s off, silent end
        x = (level * math.sin(2 * math.pi * 200 * n / 24000) if on else 0.0) + noise * rnd.uniform(-1, 1)
        frames += max(-32767, min(32767, round(x * 32767))).to_bytes(2, "little", signed=True)
    w.writeframes(bytes(frames))
    w.close()


def run(*args, env=None):
    r = subprocess.run([sys.executable, "-I", str(SCRIPT), *args], capture_output=True, text=True, env=env)
    return r.returncode, r.stdout, r.stderr


def lufs_peak(path):
    err = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-i", str(path), "-af", "ebur128=peak=true", "-f", "null", "-"],
                         capture_output=True, text=True).stderr
    value = lambda key: float([l for l in err.splitlines() if l.strip().startswith(key)][-1].split()[1])
    return value("I:"), value("Peak:")


def main():
    server = ThreadingHTTPServer(("127.0.0.1", 0), Fake)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_address[1]}"
    common = ["--url", url, "--rate", str(RATE), "--takes", "1", "--text", "one", "--text", "two"]
    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)

        # A loud reference: the output clips at 0 dB, so the reference is lowered, then gain_db sets the loudness.
        loud, out = tmp / "loud.wav", tmp / "loud-cal.wav"
        write_wav(loud, 6, 0.5)
        code, stdout, err = run(str(loud), *common, "--write", str(out))
        assert code == 0, err
        lines = stdout.splitlines()
        assert any(l.startswith("reference gain -3 dB") for l in lines), stdout
        assert "clipped samples (median) 0" in lines[-2], stdout
        assert "held at" not in stdout, stdout
        result = json.loads(lines[-1])
        assert result["ref_wav"] == str(out.resolve()) and out.exists(), result
        # The written reference has the gain of the last step: each step lowers the original, not the step before.
        step = float([l for l in lines if l.startswith("reference gain")][-1].split()[2])
        assert abs(20 * math.log10(rms_of(out.read_bytes()) / rms_of(loud.read_bytes())) - step) < 0.1, (step, stdout)
        # The fake output of the written reference, with gain_db, is at the target.
        body = json.dumps({"input": "x", "ref_audio": "data:audio/wav;base64," + base64.b64encode(out.read_bytes()).decode()}).encode()
        pcm = urllib.request.urlopen(urllib.request.Request(url + "/v1/audio/speech", body)).read()
        got = tmp / "got.wav"
        w = wave.open(str(got), "wb"); w.setnchannels(1); w.setsampwidth(2); w.setframerate(RATE); w.writeframes(pcm); w.close()
        lufs, _ = lufs_peak(got)
        assert abs(lufs + result["gain_db"] - (-22)) < 0.2, (lufs, result)
        print("ok: a clipping reference is lowered by the reported gain, and gain_db reaches the target")

        # A quiet reference: no change to it; a high target stops gain_db at -1 dBTP.
        quiet = tmp / "quiet.wav"
        write_wav(quiet, 6, 0.05)
        code, stdout, err = run(str(quiet), *common, "--target", "0")
        assert code == 0, err
        result = json.loads(stdout.splitlines()[-1])
        assert result["ref_wav"] == str(quiet.resolve()), result
        assert "held at" in stdout, stdout
        line = [l for l in stdout.splitlines() if l.startswith("reference gain +0 dB")][0]
        reported_peak = float(line.split("true peak ")[1].split()[0])
        assert abs(reported_peak + result["gain_db"] - (-1.1)) < 0.11, (line, result)
        print("ok: a quiet reference is kept, and gain_db stops at -1 dBTP")

        # The true peak with gain_db stays at -1 dBTP or below, also after rounding to 0.1 dB.
        pcm = urllib.request.urlopen(urllib.request.Request(url + "/v1/audio/speech", json.dumps(
            {"input": "x", "ref_audio": "data:audio/wav;base64," + base64.b64encode(quiet.read_bytes()).decode()}).encode())).read()
        w = wave.open(str(got), "wb"); w.setnchannels(1); w.setsampwidth(2); w.setframerate(RATE); w.writeframes(pcm); w.close()
        _, peak = lufs_peak(got)
        # ffmpeg rounds the peak to 0.1 dB: below -1.05 here means at most -1 dBTP for the real peak.
        assert peak + result["gain_db"] <= -1.05, (peak, result)
        print("ok: gain_db keeps the true peak at -1 dBTP or below, also with the rounding of ffmpeg")

        # --write must be a new path, in a folder that exists, and the script checks this before the first request.
        for target, words in [(quiet, "new file name"), (loud, "exists"), (tmp / "no-such-folder" / "x.wav", "folder")]:
            before = len(REQUESTS)
            code, _, err = run(str(quiet), *common, "--write", str(target))
            assert code != 0 and words in err, (target, err)
            assert len(REQUESTS) == before, f"{target}: the script sent requests before it refused --write"
        print("ok: --write refuses the reference, an existing file and a missing folder, before any request")

        # A reference that must be lowered needs --write: no JSON with a reference that does not exist.
        code, stdout, err = run(str(loud), *common)
        assert code != 0 and "--write" in err, (stdout, err)
        assert not any(l.startswith("{") for l in stdout.splitlines()), stdout
        print("ok: a reference that must be lowered needs --write")

        # Errors end with one line, not a traceback.
        short, notwav = tmp / "short.wav", tmp / "notwav.wav"
        write_wav(short, 0.01, 0.5)
        notwav.write_bytes(b"not a wav file")
        down = ["--url", "http://127.0.0.1:9", "--rate", str(RATE), "--takes", "1", "--text", "one"]
        for args, words in [([str(short), *common], "short"), ([str(notwav), *common], "notwav.wav"),
                            ([str(quiet), *down], "127.0.0.1:9"), ([str(quiet), *common[:4], "--text", "silent"], "silent")]:
            code, _, err = run(*args)
            assert code != 0 and "Traceback" not in err and words in err and len(err.strip().splitlines()) == 1, (args, err)
        print("ok: a short reference, a file that is not a wav, a server that is down and a silent output give one line")

        # Warnings about the reference.
        long_noisy = tmp / "long.wav"
        write_wav(long_noisy, 16, 0.05, noise=0.02)
        code, stdout, err = run(str(long_noisy), *common)
        assert code == 0, err
        assert "first 15 s" in stdout and "noise floor" in stdout, stdout
        code, stdout, _ = run(str(quiet), *common)
        assert "warning" not in stdout, stdout
        open_end = tmp / "open.wav"
        write_wav(open_end, 2.4, 0.05, silent_end=False)  # a burst at the end
        code, stdout, err = run(str(open_end), *common)
        assert code == 0 and "does not end in silence" in stdout, (stdout, err)
        print("ok: warnings for a long, a noisy and an open-ended reference, none for a clean one")

        # --rounds ends with the output still clipping and no --write: the last line does not claim a clean output.
        code, stdout, err = run(str(loud), "--url", url, "--rate", str(RATE), "--takes", "1", "--text", "hot", "--rounds", "1")
        assert code != 0 and "still clips" in stdout and "does not clip" not in err, (stdout, err)
        print("ok: with no --write, the stop line does not claim a clean output when the output still clips")

        # --rounds 0 lowers nothing: the script warns, names the original reference and writes no file.
        code, stdout, err = run(str(loud), *common, "--rounds", "0", "--write", str(tmp / "loud-r0.wav"))
        assert code == 0 and "still clips at a reference gain of +0 dB" in stdout, (stdout, err)
        assert json.loads(stdout.splitlines()[-1])["ref_wav"] == str(loud.resolve()), stdout
        assert not (tmp / "loud-r0.wav").exists()
        print("ok: --rounds ends the lowering, with a warning")

        # --config: the url, the rate and the request fields come from tts.
        cfg = tmp / "config.json"
        cfg.write_text(json.dumps({"tts": {"url": url, "rate": RATE, "request": {"model": "m1", "voice": "v1"}}}))
        before = len(REQUESTS)
        code, _, err = run(str(quiet), "--config", str(cfg), "--takes", "1", "--text", "one")
        assert code == 0, err
        assert len(REQUESTS) > before and all(b["model"] == "m1" and b["voice"] == "v1" and b["stream"] is True
                                              and b["stream_format"] == "audio" and b["response_format"] == "pcm"
                                              for b in REQUESTS[before:]), REQUESTS[before:]
        print("ok: --config gives the url, the rate and the request fields")

        # "stream": null in tts.request: the request has no stream field (a server can refuse it).
        cfg.write_text(json.dumps({"tts": {"url": url, "rate": RATE, "request": {"stream": None}}}))
        before = len(REQUESTS)
        code, _, err = run(str(quiet), "--config", str(cfg), "--takes", "1", "--text", "one")
        assert code == 0 and len(REQUESTS) > before and all("stream" not in b for b in REQUESTS[before:]), (err, REQUESTS[before:])
        print('ok: "stream": null leaves the field out of the request')

        # The median clipped count stops the lowering: one text of three clips, so the reference stays.
        # With a high target the peak sets gain_db: the highest peak (of "hot"), not the median one. The loudness
        # in the line is the median (of "one"), not the loudest or the quietest take.
        code, stdout, err = run(str(quiet), "--url", url, "--rate", str(RATE), "--takes", "1",
                                "--text", "one", "--text", "soft", "--text", "hot", "--target", "0")
        assert code == 0 and "reference gain -3 dB" not in stdout, (stdout, err)
        outputs = {}
        for text in ["one", "hot"]:
            pcm = urllib.request.urlopen(urllib.request.Request(url + "/v1/audio/speech", json.dumps(
                {"input": text, "ref_audio": "data:audio/wav;base64," + base64.b64encode(quiet.read_bytes()).decode()}).encode())).read()
            w = wave.open(str(got), "wb"); w.setnchannels(1); w.setsampwidth(2); w.setframerate(RATE); w.writeframes(pcm); w.close()
            outputs[text] = lufs_peak(got)
        line = [l for l in stdout.splitlines() if l.startswith("reference gain +0 dB")][0]
        assert f"output {outputs['one'][0]:.1f} LUFS" in line, (line, outputs)
        assert json.loads(stdout.splitlines()[-1])["gain_db"] == round(-1.1 - outputs["hot"][1], 1), (stdout, outputs)
        print("ok: the median, not the worst take, stops the lowering; the highest peak sets the gain")

        # --takes 2 sends each text twice.
        before = len(REQUESTS)
        code, _, err = run(str(quiet), "--url", url, "--rate", str(RATE), "--takes", "2", "--text", "one", "--text", "two")
        assert code == 0 and len(REQUESTS) - before == 4, (err, len(REQUESTS) - before)
        print("ok: --takes 2 sends each text twice")

        # A clip on the negative half only also counts.
        code, stdout, err = run(str(quiet), "--url", url, "--rate", str(RATE), "--takes", "1", "--text", "neg",
                                "--rounds", "1", "--write", str(tmp / "neg.wav"))
        assert code == 0 and "reference gain -3 dB" in stdout, (stdout, err)
        print("ok: a clip on the negative half counts")

        # A take too short for a loudness stops the script and names its text. With the rate of --config, 0.42 s
        # can be measured; read at the default rate of 24000 Hz, it is too short.
        code, _, err = run(str(quiet), "--url", url, "--rate", str(RATE), "--takes", "1", "--text", "one", "--text", "short")
        assert code != 0 and "Traceback" not in err and '"short"' in err, err
        cfg.write_text(json.dumps({"tts": {"url": url, "rate": RATE}}))
        code, stdout, err = run(str(quiet), "--config", str(cfg), "--takes", "1", "--text", "edge")
        assert code == 0, err
        print("ok: a take too short to measure stops the script; --config gives the rate")

        # wingman refuses a gain_db outside -60 to +40 dB, so the script does not print one.
        code, stdout, err = run(str(quiet), "--url", url, "--rate", str(RATE), "--takes", "1", "--text", "one", "--target", "-100")
        assert code != 0 and "-60 to +40" in err.strip().splitlines()[-1] and not any(l.startswith("{") for l in stdout.splitlines()), (stdout, err)
        print("ok: a gain_db outside -60 to +40 dB stops the script")

        # The ceiling holds at the edge where the target sets the gain: the rounding of ffmpeg and the
        # rounding of gain_db together stay at or below -1 dBTP.
        loader = importlib.machinery.SourceFileLoader("calibrate", str(SCRIPT))
        mod = importlib.util.module_from_spec(importlib.util.spec_from_loader("calibrate", loader))
        loader.exec_module(mod)
        for peak10 in range(-200, -20):
            for lufs100 in range(-4000, -2200, 7):
                peak, lufs = peak10 / 10, lufs100 / 100
                gain, held = mod.gain_for(lufs, peak, -22.0)
                assert peak + 0.05 + gain <= -1.0 + 1e-9, (peak, lufs, gain, held)
                assert held == (gain < round(-22.0 - lufs, 1)), (peak, lufs, gain, held)
        gain, _ = mod.gain_for(-21.96, -5.0, -22.0)  # round(-0.04, 1) is -0.0
        assert gain == 0 and math.copysign(1, gain) == 1, gain
        print("ok: gain_for keeps the real peak at -1 dBTP or below, held or not; it never gives -0.0")

        # More errors that end with one line.
        bad, shape, rate, nourl, numurl = (tmp / f"{n}.json" for n in ["bad", "shape", "rate", "nourl", "numurl"])
        nourl.write_text(json.dumps({"tts": {"rate": RATE}}))
        numurl.write_text(json.dumps({"tts": {"url": 3}}))
        slow_wav = tmp / "slow.wav"
        w = wave.open(str(slow_wav), "wb"); w.setnchannels(1); w.setsampwidth(2); w.setframerate(30); w.writeframes(bytes(600)); w.close()
        cut_wav = tmp / "cut.wav"
        cut_wav.write_bytes(quiet.read_bytes()[:-1])  # a header that is right, and a last sample of one byte
        bad.write_text("{}")
        shape.write_text(json.dumps({"tts": {"url": url, "request": ["a"]}}))
        rate.write_text(json.dumps({"tts": {"url": url, "rate": "22050"}}))
        no_ffmpeg = {**os.environ, "PATH": str(tmp / "empty")}
        cases = [([str(tmp / "missing.wav"), *common], "cannot read", None),
                 ([str(quiet), "--config", str(tmp / "missing.json")], "missing.json", None),
                 ([str(quiet), "--config", str(bad)], "tts", None),
                 ([str(quiet), *common[:4], "--takes", "0"], "--takes", None),
                 ([str(quiet), *common[:4], "--rounds", "-1"], "--rounds", None),
                 ([str(quiet), *common[:4], "--text", "refused"], "422", None),
                 ([str(quiet), *common[:4], "--text", "cut"], "IncompleteRead", None),
                 ([str(quiet), *common[:4], "--target", "nan"], "--target", None),
                 ([str(quiet), "--url", "localhost", "--rate", str(RATE)], "http://", None),
                 ([str(quiet), "--url", url, "--rate", "-1"], "--rate", None),
                 ([str(quiet), "--config", str(shape)], "tts.request", None),
                 ([str(quiet), "--config", str(rate)], "tts.rate", None),
                 ([str(quiet), "--config", str(nourl)], "tts.url", None),
                 ([str(quiet), "--config", str(numurl)], "tts.url", None),
                 ([str(cut_wav), *common], "cut.wav", None),
                 ([str(slow_wav), *common], "8000 Hz", None),
                 ([str(quiet), "--url", "http://[::1", "--rate", str(RATE)], "http://[::1", None),
                 ([str(quiet), *common[:4], "--target", "loud"], "invalid number value", None),
                 ([str(quiet), *common[:4], "--rounds", "abc"], "invalid whole number value", None),
                 ([str(quiet), *common], "ffmpeg", no_ffmpeg)]
        for args, words, env in cases:
            before = len(REQUESTS)
            code, _, err = run(*args, env=env)
            # argparse prints its usage lines before the error line
            assert code != 0 and "Traceback" not in err and words in err.strip().splitlines()[-1], (args, err)
            if env is not None:
                assert len(REQUESTS) == before, "the script sent requests without ffmpeg"
        print("ok: a missing reference, a bad config, no ffmpeg, bad numbers, an HTTP error and a cut body give one line")

        # A --write folder that cannot be written is refused before the first request.
        ro = tmp / "ro"
        ro.mkdir()
        ro.chmod(0o555)
        before = len(REQUESTS)
        code, _, err = run(str(loud), *common, "--write", str(ro / "x.wav"))
        ro.chmod(0o755)
        assert code != 0 and "cannot be written" in err and len(REQUESTS) == before, err
        print("ok: --write refuses a folder that cannot be written, before any request")
    server.shutdown()


if __name__ == "__main__":
    main()
