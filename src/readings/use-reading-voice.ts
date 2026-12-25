import React from 'react';
import { ROW_COUNT } from './reading-cells';
import { applyVoiceNumber, playRejectSound, useVoiceEntry } from './voice-entry';
import type { ReadingEntry, ReadingEntrySession } from './use-reading-entry';

/**
 * Voice-entry bridge for the recorder form (issue #68 extraction from
 * ReadingForm; voice itself is issue #19 in voice-entry.ts). This hook
 * connects the recognizer callbacks to the session and entry hooks:
 * recognized numbers are saved through the same local-first commit path
 * as manual entry, and rejections flash the focused cell with the reject
 * sound. A commit paints synchronously from in-memory state (#165), so
 * each utterance reads the cells and focus left by the previous one with
 * no queue behind disk or network saves. The dev-only
 * `window.__templogVoiceTest` seam is exposed
 * here exactly as the form exposed it before, so browser tests can drive
 * entry without a microphone.
 */
export function useReadingVoice(session: ReadingEntrySession, entry: ReadingEntry, entryClosed: boolean) {
  const { setStatus } = session;
  const voiceStopRef = React.useRef<() => Promise<void>>(async () => undefined);
  const voiceRejectTimerRef = React.useRef<number | undefined>(undefined);
  const [voiceFlash, setVoiceFlash] = React.useState(false);
  const [voiceRejectCount, setVoiceRejectCount] = React.useState(0);
  React.useEffect(() => () => {
    if (voiceRejectTimerRef.current) window.clearTimeout(voiceRejectTimerRef.current);
  }, []);

  function saveVoiceNumber(voiceValue: number): Promise<void> {
    if (!session.editableNow()) { void voiceStopRef.current(); return Promise.resolve(); }
    // Read the ref-backed latest state: commits paint synchronously, so
    // this utterance builds on the cells every earlier utterance painted.
    const state = session.getLocalState();
    if (!state) return Promise.resolve();
    const applied = applyVoiceNumber({
      cells: state.cells,
      focused: entry.focusedRef.current,
      value: voiceValue,
      skipProduct: entry.skipProductRef.current,
      recordedAt: new Date().toISOString(),
      rowCount: ROW_COUNT,
    });
    return session.commitCells(applied.cells).then((committed) => {
      if (committed) {
        entry.setFocusedAndRef(applied.nextFocus);
        setStatus(applied.status);
      }
    });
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
