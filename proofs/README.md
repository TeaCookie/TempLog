# Speech recognition proof

Serve `on-device-number-recognition.html` from HTTPS or `localhost`, then open it on a
physical iPhone and Android phone. The page requires `SpeechRecognition.processLocally`
and never switches to a remote recognizer. If local recognition or the English language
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

## Decision

Pending the physical-device runs above. Do not treat the recognizer as approved for
recording until both platforms have been evaluated in the noisy environment.
