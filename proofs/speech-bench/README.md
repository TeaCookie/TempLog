# Internal research: local speech model comparison (issue #39)

These results are from a synthetic benchmark. They are research evidence only, not a production compatibility certification; physical-device testing remains a separate requirement.\n\n## Result

Test **Vosk small en-US limited to number words** on real phones next. It had the best accuracy and
the smallest complete download of the candidates measured. This is not yet a go for recording:
it still has to pass real voices and real cooler noise.

## Accuracy (synthetic speech)

280 readings per condition: 14 phrases, 20 LibriTTS voices from Piper. "Exact" means the number
words match; "point" between digits is optional. Noise is generated hum plus filtered hiss.
False accepts: 60 non-reading sentences that came out as a savable number.

| Engine | Clean | 10 dB | 0 dB | False accepts at 10 dB |
| --- | ---: | ---: | ---: | ---: |
| Vosk small, number grammar | 258 (92%) | 216 (77%) | 6 (2%) | 7 / 60 |
| Whisper tiny.en int8 | 198 (71%) | 110 (39%) | 28 (10%) | 0 / 60 |
| Moonshine tiny int8 | 156 (56%) | 84 (30%) | 6 (2%) | 0 / 60 |
| Vosk small, open vocabulary | 122 (44%) | 84 (30%) | 6 (2%) | 0 / 60 |
| Zipformer 20M int8 (inconclusive) | 0 | 0 | 0 | 0 / 60 |

- Vosk with grammar, clean: 20/20 on every phrase except "twenty one" (10/20) and "twenty one five" (8/20).
  Isolated "four" and "point" were 20/20.
- The grammar forces speech into number words, so some unrelated speech is accepted. #19 needs rejection.
- Moonshine returned nothing for much of the audio with 0.5 s of silence around it, so it was scored with 0.1 s.
  The other engines were scored with 0.5 s.
- Zipformer transcribed its long sample files but mostly returned nothing on these short clips.
  A setup problem has not been ruled out.
- 0 dB defeats every engine here.

## Download size

MB = 1,000,000 bytes. Compressed figures use gzip. Measured from the files, not from a phone's network log.

| Option | Model | Runtime | Approx. download | How measured |
| --- | --- | --- | ---: | --- |
| Browser built-in | fetched by Chrome | none in the app | 0 from the app; Chrome's own: 236.3 on disk | Windows folder sizes, see below |
| Vosk small + vosk-browser 0.0.8 | 41.2 (70.9 unpacked) | 5.8 raw, 2.4 gzip | 44 | model archive and `dist/vosk.js` |
| Zipformer 20M int8 | 45.2 raw, 39.8 gzip | not measured | over 40 | files used by the benchmark |
| Whisper tiny.en int8 | 103.6 raw, 60.9 gzip | not measured | over 61 | files used by the benchmark |
| Moonshine tiny int8 | 124.0 raw, 104.1 gzip | 13.2 raw, 6.4 gzip | 110 | model files; runtime from `@moonshine-ai/moonshine-wasm` 0.1.6 |

`@lichess-org/vosk-browser` 0.0.3 is a smaller fork (1.2 MB package, 3.0 MB wasm unpacked). It was not tested.

### Chrome's component (Windows)

Measured on the Windows desktop on 2026-12-04:

| Folder | Size on disk |
| --- | ---: |
| `SODA` | 33.7 MB |
| `SODALanguagePacks` | 202.6 MB |
| Total | 236.3 MB |

The folder contents were not listed, so other languages or older versions may be included.

Measured after installing the language pack, with this PowerShell:

```powershell
$root = "$env:LOCALAPPDATA\Google\Chrome\User Data"
foreach ($name in "SODA", "SODALanguagePacks") {
  $sum = (Get-ChildItem "$root\$name" -Recurse -File | Measure-Object Length -Sum).Sum
  "{0}: {1:N1} MB on disk" -f $name, ($sum / 1e6)
}
```

This is size on disk, not transfer size, and is shared by all sites in that Chrome profile.

## Browser support

- Built-in on-device: worked on Windows Chrome 158; reported unavailable on the tested Android phone; iPhone untested.
- Vosk page (`/proofs/vosk-recognition.html`): loads and recognizes in headless desktop Chromium using a
  recorded clip as the microphone (one clip, heard "fifteen four" for "sixteen four"). **Untested on phones.**

## Licences

vosk-browser and the Vosk small en-US model are Apache-2.0; Moonshine's wasm package is MIT.
Check the licence of any other model before shipping it.

## Limits

Synthetic voices and noise only. The benchmark uses native Vosk 0.3.45; vosk-browser bundles an older
build (last published 2022), so browser accuracy may differ.

## Reproduce

```sh
pip install vosk==0.3.45 "sherpa-onnx==1.12.40" numpy
python bench.py MODELS_DIR
```

Extract into `MODELS_DIR`: `sherpa-onnx-moonshine-tiny-en-int8`, `sherpa-onnx-whisper-tiny.en` and
`sherpa-onnx-streaming-zipformer-en-20M-2023-02-17` (k2-fsa/sherpa-onnx `asr-models` release),
`vits-piper-en_US-libritts_r-medium` (`tts-models` release), and the Vosk model listed in
`scripts/fetch-vosk.mjs`. Raw output is in `results.json`.
