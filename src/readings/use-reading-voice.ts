import React from 'react';
import { chainSerial } from './reading-entry';
import { ROW_COUNT } from './reading-cells';
import { applyVoiceNumber, playRejectSound, useVoiceEntry } from './voice-entry';
import type { ReadingEntry, ReadingEntrySession } from './use-reading-entry';

/**
 * Voice-entry bridge for the recorder form (issue #68 extraction from
 * ReadingForm; voice itself is issue #19 in voice-entry.ts). This hook
 * connects the recognizer callbacks to the session and entry hooks:
 * recognized numbers are saved through the same local-first commit path
 * as manual entry, serialized through a queue so rapid utterances never
 * act on stale cells, and rejections flash the focused cell with the
 * reject sound. The dev-only `window.__templogVoiceTest` seam is exposed
 * here exactly as the form exposed it before, so browser tests can drive
 * entry without a microphone.
 */
export function useReadingVoice(session: ReadingEntrySession, entry: ReadingEntry, entryClosed: boolean) {
  const { setStatus } = session;
  const voiceQueueRef = React.useRef<Promise<void>>(Promise.resolve());
  const voiceStopRef = React.useRef<() => Promise<void>>(async () => undefined);
  const voiceRejectTimerRef = React.useRef<number | undefined>(undefined);
  const [voiceFlash, setVoiceFlash] = React.useState(false);
  const [voiceRejectCount, setVoiceRejectCount] = React.useState(0);
  React.useEffect(() => () => {
    if (voiceRejectTimerRef.current) window.clearTimeout(voiceRejectTimerRef.current);
  }, []);

  function saveVoiceNumber(voiceValue: number): Promise<void> {
    const run = async () => {
      if (!session.editableNow()) { void voiceStopRef.current(); return; }
      // Read the ref-backed latest state at execution time: queued voice
      // saves must see cells committed by earlier queued saves.
      const state = session.getLocalState();
      if (!state) return;
      const applied = applyVoiceNumber({
        cells: state.cells,
        focused: entry.focusedRef.current,
        value: voiceValue,
        skipProduct: entry.skipProductRef.current,
        recordedAt: new Date().toISOString(),
        rowCount: ROW_COUNT,
      });
      if (await session.commitCells(applied.cells)) {
        entry.setFocusedAndRef(applied.nextFocus);
        setStatus(applied.status);
      }
    };
    const queued = chainSerial(voiceQueueRef.current, run);
    voiceQueueRef.current = queued.then(() => undefined, () => undefined);
    return queued;
  }

  function handleVoiceReject() {
    playRejectSound();
    setVoiceRejectCount((count) => count + 1);
    setVoiceFlash(true);
    setStatus("Didn't recognize that number. Try again.");
    if (voiceRejectTimerRef.current) window.clearTimeout(voiceRejectTimerRef.current);
    voiceRejectTimerRef.current = window.setTimeout(() => setVoiceFlash(false), 900);
  }

  const voice = useVoiceEntry(
    { onNumber: (voiceValue) => saveVoiceNumber(voiceValue), onReject: handleVoiceReject, getNegativeOn: () => entry.negativeRef.current },
    { testMode: import.meta.env.DEV },
  );
  voiceStopRef.current = voice.stop;

  // Test seam only (dev builds): typed word sequences in place of the mic.
  React.useEffect(() => {
    if (!import.meta.env.DEV) return;
    const testWindow = window as unknown as {
      __templogVoiceTest?: {
        start: () => Promise<void>; stop: () => Promise<void>;
        injectWords: (words: string) => boolean; isListening: () => boolean;
      };
    };
    testWindow.__templogVoiceTest = {
      start: () => voice.start({ typedTestMode: true }),
      stop: () => voice.stop(),
      injectWords: (words: string) => voice.injectWords(words),
      isListening: () => voice.listening,
    };
    return () => { delete testWindow.__templogVoiceTest; };
  }, [voice, voice.listening]);

  React.useEffect(() => {
    if (entryClosed && voice.listening) void voice.stop();
  }, [entryClosed, voice.listening, voice.stop]);

  return { voice, voiceFlash, voiceRejectCount };
}
