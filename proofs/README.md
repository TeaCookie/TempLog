# Internal validation: speech recognition proof

This is an engineering validation checklist, not a user guide or a claim of broad device compatibility. The physical-device results below remain pending.\n\nOpen `/proofs/on-device-number-recognition.html` on the deployed app (the file is in
`public/proofs/`) on a physical iPhone and Android phone. The page requires `SpeechRecognition.processLocally`
and never switches to a remote recognizer. If local recognition or the English (`en-US`) language
pack is unavailable, the page reports that and leaves the microphone stopped.

## Device check

For each device, record the phone model, OS version, browser and version, date, and
whether the app was installed to the home screen. Allow microphone access and install
the on-device English pack if prompted. Confirm that the page reports it is ready.

Speak each displayed phrase once in a quiet room, then repeat beside a running cooler:

- sixteen four
- sixteen
- four
- twenty one
- twenty one five
- positive four
- negative
- point
- negative sixteen four

The page records exact phrase hits and misses, the transcript, and attempt counts.
Repeat each phrase at least five times in each environment. Record the resulting
counts and any unsupported-browser or language-pack errors below. No device run has
been performed as part of this code change.

## Results

| Device / browser | Environment | Hits / attempts | Notes |
| --- | --- | ---: | --- |
| iPhone: pending | Quiet room | — | Manual device run required |
| iPhone: pending | Beside cooler | — | Manual device run required |
| Android: pending | Quiet room | — | Manual device run required |
| Android: pending | Beside cooler | — | Manual device run required |

## Desktop observations

Windows, Chrome 158, `en-US`, informal runs without repeated counts per phrase.

- The language pack installed from a click with `processLocally: true`.
- Isolated "four" and "point" often returned no result. "Four degrees" was recognized.
- Final results sometimes merged digits ("215", "-164") where live text kept them apart.
- Phrase boosting coincided with long repeated output, so it was removed.

## Decision

Pending the physical-device runs above. Do not treat the recognizer as approved for
recording until both platforms have been evaluated in the noisy environment.

## Recorder UI test page

`/proofs/recorder-ui.html` is a standalone mirror of the recorder screen (50-row
table, numpad, directional pad, voice loading bar) for testing without sign-in
or a database. Voice entry there uses the real on-device Vosk model through
the microphone; nothing is saved or uploaded.
