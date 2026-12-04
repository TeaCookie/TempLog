"""Compare local speech models on short temperature readings (synthetic speech).

Usage: python bench.py MODELS_DIR   (see README.md for the model downloads)
"""
import glob, json, re, sys, time
import numpy as np
import sherpa_onnx
import vosk

ROOT = sys.argv[1]
RATE = 16000
SPEAKERS = list(range(3, 900, 45))  # 20 LibriTTS voices
PHRASES = ["sixteen four", "sixteen", "four", "twenty one", "twenty one five",
           "positive four", "negative", "point", "negative sixteen four",
           "sixteen point four", "thirteen", "thirty", "nine", "negative four"]
OTHER = ["where did you put the boxes", "close the door please", "I will be right back"]
UNITS = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split()
TENS = dict(zip("twenty thirty forty fifty sixty".split(), range(20, 70, 10)))
GRAMMAR = UNITS + list(TENS) + ["point", "negative", "positive", "[unk]"]

def find(pattern):
    hits = glob.glob(f"{ROOT}/**/{pattern}", recursive=True)
    if not hits:
        sys.exit(f"missing model file: {pattern}")
    return sorted(hits)[0]

def tokens(text):
    t = text.lower().strip()
    t = re.sub(r"(^|\s)[-−](?=\s*\d)", r"\1negative ", t)
    t = re.sub(r"(\d)\s*\.\s*(?=\d)", r"\1 point ", t)
    t = re.sub(r"(\d)\s*-\s*(?=\d)", r"\1 ", t)
    t = re.sub(r"\bminus\b", "negative", t).replace("°", " ")
    words = re.sub(r"[^a-z0-9\[\] ]", " ", t).split()
    out, i = [], 0
    while i < len(words):
        w = words[i]
        if w in TENS:
            value = TENS[w]
            if i + 1 < len(words) and words[i + 1] in UNITS[1:10]:
                value += UNITS.index(words[i + 1]); i += 1
            out.append(str(value))
        elif w in UNITS:
            out.append(str(UNITS.index(w)))
        else:
            out.append(w)
        i += 1
    return out

def score(expected, heard):
    e, h = tokens(expected), tokens(heard)
    # "point" is optional between digits: "sixteen four" and "sixteen point four" mean 16.4
    def drop(x): return [w for i, w in enumerate(x) if not (w == "point" and 0 < i < len(x) - 1)]
    e, h = drop(e), drop(h)
    if e == h:
        return "exact"
    return "merged" if "".join(e) == "".join(h) else "wrong"

def resample(x, sr):
    n = int(len(x) * RATE / sr)
    return np.interp(np.linspace(0, len(x) - 1, n), np.arange(len(x)), x).astype(np.float32)

def synthesize():
    m = find("en_US-libritts_r-medium.onnx"); d = m.rsplit("/", 1)[0]
    tts = sherpa_onnx.OfflineTts(sherpa_onnx.OfflineTtsConfig(model=sherpa_onnx.OfflineTtsModelConfig(
        vits=sherpa_onnx.OfflineTtsVitsModelConfig(model=m, tokens=f"{d}/tokens.txt", data_dir=f"{d}/espeak-ng-data"), num_threads=4)))
    clips = []
    for sid in SPEAKERS:
        for text in PHRASES + OTHER:
            a = tts.generate(text + ".", sid=sid, speed=1.0)
            clips.append((text, resample(np.asarray(a.samples), a.sample_rate)))
    return clips

def condition(x, snr, rng, pad):
    """Pad with `pad` seconds of silence and add cooler-like noise (hum plus low-passed hiss) at the given SNR."""
    y = np.concatenate([np.zeros(int(pad * RATE)), x, np.zeros(int(pad * RATE))]).astype(np.float32)
    if snr is None:
        return y
    t = np.arange(len(y)) / RATE
    hiss = np.convolve(rng.standard_normal(len(y)), np.ones(6) / 6, "same")
    noise = hiss / hiss.std() + 0.7 * (np.sin(2*np.pi*60*t) + 0.5*np.sin(2*np.pi*120*t) + 0.3*np.sin(2*np.pi*180*t))
    speech_rms = np.sqrt(np.mean(x[np.abs(x) > 0.02] ** 2))
    noise *= speech_rms / (10 ** (snr / 20)) / noise.std()
    return np.clip(y + noise, -1, 1).astype(np.float32)

def vosk_engine(grammar):
    vosk.SetLogLevel(-1)
    model = vosk.Model(find("am/final.mdl").rsplit("/am/", 1)[0])
    def run(x):
        r = vosk.KaldiRecognizer(model, RATE, json.dumps(GRAMMAR)) if grammar else vosk.KaldiRecognizer(model, RATE)
        pcm = (x * 32767).astype(np.int16).tobytes()
        parts = []
        for i in range(0, len(pcm), 8000):
            if r.AcceptWaveform(pcm[i:i+8000]):
                parts.append(json.loads(r.Result())["text"])
        parts.append(json.loads(r.FinalResult())["text"])
        return " ".join(p for p in parts if p)
    return run

def offline(rec):
    def run(x):
        s = rec.create_stream(); s.accept_waveform(RATE, x); rec.decode_stream(s)
        return s.result.text
    return run

def zipformer():
    d = find("encoder-epoch-99-avg-1.int8.onnx").rsplit("/", 1)[0]
    rec = sherpa_onnx.OnlineRecognizer.from_transducer(tokens=f"{d}/tokens.txt",
        encoder=f"{d}/encoder-epoch-99-avg-1.int8.onnx", decoder=f"{d}/decoder-epoch-99-avg-1.onnx",
        joiner=f"{d}/joiner-epoch-99-avg-1.int8.onnx", num_threads=1)
    def run(x):
        s = rec.create_stream(); s.accept_waveform(RATE, x)
        s.accept_waveform(RATE, np.zeros(8000, dtype=np.float32)); s.input_finished()
        while rec.is_ready(s):
            rec.decode_stream(s)
        return rec.get_result(s)
    return run

def moonshine():
    d = find("cached_decode.int8.onnx").rsplit("/", 1)[0]
    return offline(sherpa_onnx.OfflineRecognizer.from_moonshine(preprocessor=f"{d}/preprocess.onnx",
        encoder=f"{d}/encode.int8.onnx", uncached_decoder=f"{d}/uncached_decode.int8.onnx",
        cached_decoder=f"{d}/cached_decode.int8.onnx", tokens=f"{d}/tokens.txt", num_threads=1))

def whisper():
    e = find("tiny.en-encoder.int8.onnx"); d = e.rsplit("/", 1)[0]
    return offline(sherpa_onnx.OfflineRecognizer.from_whisper(encoder=e,
        decoder=f"{d}/tiny.en-decoder.int8.onnx", tokens=f"{d}/tiny.en-tokens.txt", num_threads=1))

def main():
    clips = synthesize()
    engines = {"vosk-small + number grammar": vosk_engine(True), "vosk-small open vocabulary": vosk_engine(False),
               "zipformer-20M int8": zipformer(), "moonshine-tiny int8": moonshine(), "whisper-tiny.en int8": whisper()}
    results = []
    for label, snr in [("clean", None), ("noise 10 dB", 10), ("noise 0 dB", 0)]:
        for name, run in engines.items():
            rng = np.random.default_rng(1)
            # Moonshine returns nothing for much of the audio with long silence, so it gets tight padding.
            pad = 0.1 if name.startswith("moonshine") else 0.5
            audio = [(t, condition(x, snr, rng, pad)) for t, x in clips]
            start = time.time()
            heard = [(t, run(x)) for t, x in audio]
            secs = (time.time() - start) / len(audio)
            nums = [(t, h, score(t, h)) for t, h in heard if t in PHRASES]
            other = [h for t, h in heard if t in OTHER]
            # Non-readings are safe if the output contains no number to save.
            false_accepts = sum(any(w.isdigit() for w in tokens(h)) and all(w.isdigit() or w in ("point", "negative", "positive") for w in tokens(h)) for h in other)
            row = dict(engine=name, condition=label, n=len(nums), exact=sum(s == "exact" for *_, s in nums),
                       merged=sum(s == "merged" for *_, s in nums), empty=sum(not h.strip() for _, h, _ in nums),
                       false_accepts=false_accepts, other=len(other), seconds_per_clip=round(secs, 3),
                       per_phrase={p: sum(s == "exact" for t, _, s in nums if t == p) for p in PHRASES},
                       samples=[(t, h) for t, h, s in nums if s == "wrong"][:25])
            results.append(row)
            print(f"{label:12} {name:28} exact {row['exact']}/{row['n']} merged {row['merged']} empty {row['empty']} false-accept {false_accepts}/{len(other)} {secs:.3f}s", flush=True)
    json.dump(results, open("results.json", "w"), indent=1)

main()
