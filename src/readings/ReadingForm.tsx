import React from 'react';
import {
  advanceFocus,
  appendDigit,
  applyManualReading,
  applyProductEmpty,
  cellsHaveEntries,
  entrySeed,
  parseManualReading,
  ROW_COUNT,
  type FocusedCell,
} from './reading-cells';
import {
  FinishPendingPanel,
  KeyVerificationPanel,
  RecorderControls,
  RecorderTable,
  SessionStartPanel,
  SessionToolbar,
  StorageUnsupportedPanel,
} from './reading-form-view';
import { recorderPhase } from './recorder-session-state';
import { useRecorderSession, type RecorderSessionCallbacks } from './use-recorder-session';
import { useAdminKeyTrust } from './use-admin-key-trust';
import { applyVoiceNumber, playRejectSound, useVoiceEntry } from './voice-entry';

/**
 * Recorder form composition (issue #68 refactor, behavior-preserving).
 *
 * Boundaries:
 * - presentation: reading-form-view.tsx panels (pure props -> markup);
 * - lifecycle + persistence/synchronization: useRecorderSession (load,
 *   resume, create, local-first commit, draft sync, durable Finish, wipe
 *   gating) behind the encrypted local snapshot store (#67) and the
 *   frozen #76 contract in session-sync.ts;
 * - manager-key trust: useAdminKeyTrust;
 * - validation/cell-update/focus rules: reading-cells.ts (pure, tested);
 * - voice (#19): saveVoiceNumber -> applyVoiceNumber -> commitCells,
 *   unchanged, with the dev `__templogVoiceTest` seam below.
 *
 * This component keeps only entry-control state (focus, numpad draft,
 * toggles) and wires the manual/voice entry handlers to the session hook.
 */
export function ReadingForm({ requireKeyVerification = false }: { requireKeyVerification?: boolean }) {
  const [focused, setFocused] = React.useState<FocusedCell>({ row: 0, field: 'temp' });
  const [value, setValue] = React.useState('');
  const [negative, setNegative] = React.useState(true);
  const [skipProduct, setSkipProduct] = React.useState(false);

  // Entry resets the session hook asks for after local commits / Finish wipe.
  const sessionCallbacksRef = React.useRef<RecorderSessionCallbacks | undefined>(undefined);
  sessionCallbacksRef.current = {
    onCommitted: () => setValue(''),
    onSessionCleared: () => {
      setValue('');
      setFocused({ row: 0, field: 'temp' });
    },
  };

  const keyTrust = useAdminKeyTrust(requireKeyVerification);
  const session = useRecorderSession({
    getUploadRecipients: keyTrust.getUploadRecipients,
    keyTrustStatus: keyTrust.keyTrustStatus,
    callbacksRef: sessionCallbacksRef,
  });
  const {
    localStore, loaded, storageUnsupported, localState, cells, finishRequested,
    pastDeadline, resumedAtLoad, starting, saving, setSaving, status, setStatus,
  } = session;

  // Voice entry (#19): refs mirror the latest focus and toggles so async
  // recognizer callbacks never act on stale render state. The controller
  // itself lives in voice-entry.ts; this form only supplies save/reject.
  const focusedRef = React.useRef(focused);
  const negativeRef = React.useRef(negative);
  const skipProductRef = React.useRef(skipProduct);
  const voiceQueueRef = React.useRef<Promise<void>>(Promise.resolve());
  const voiceStopRef = React.useRef<() => Promise<void>>(async () => undefined);
  const voiceRejectTimerRef = React.useRef<number | undefined>(undefined);
  const [voiceFlash, setVoiceFlash] = React.useState(false);
  const [voiceRejectCount, setVoiceRejectCount] = React.useState(0);
  React.useEffect(() => { focusedRef.current = focused; }, [focused]);
  React.useEffect(() => { negativeRef.current = negative; }, [negative]);
  React.useEffect(() => { skipProductRef.current = skipProduct; }, [skipProduct]);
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
        focused: focusedRef.current,
        value: voiceValue,
        skipProduct: skipProductRef.current,
        recordedAt: new Date().toISOString(),
        rowCount: ROW_COUNT,
      });
      if (await session.commitCells(applied.cells)) {
        focusedRef.current = applied.nextFocus;
        setFocused(applied.nextFocus);
        setStatus(applied.status);
      }
    };
    const queued = voiceQueueRef.current.then(run, run);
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
    { onNumber: (voiceValue) => saveVoiceNumber(voiceValue), onReject: handleVoiceReject, getNegativeOn: () => negativeRef.current },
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

  function focusCell(next: FocusedCell) {
    focusedRef.current = next;
    const seed = entrySeed(cells[next.row][next.field]);
    setFocused(next);
    setValue(seed.text);
    if (seed.negative !== null) setNegative(seed.negative);
    setStatus('');
  }

  function moveFocus(rowDelta: number, fieldDelta: number) {
    focusCell(advanceFocus(focused, rowDelta, fieldDelta, ROW_COUNT));
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLElement>) {
    if (saving || finishRequested) return;
    const moves: Record<string, [number, number]> = {
      ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1],
    };
    const movement = moves[event.key];
    if (movement) {
      event.preventDefault();
      moveFocus(...movement);
    }
  }

  function enterDigit(digit: string) {
    setValue((current) => appendDigit(current, digit));
    setStatus('');
  }

  async function markProductEmpty() {
    const cell = focused;
    if (cell.field !== 'product' || saving || !session.editableNow()) return;
    setSaving(true); setStatus('');
    try {
      const applied = applyProductEmpty({ cells, focused: cell, recordedAt: new Date().toISOString(), rowCount: ROW_COUNT });
      if (await session.commitCells(applied.cells)) {
        setFocused(applied.nextFocus);
        setStatus(applied.status);
      }
    } finally { setSaving(false); }
  }

  async function saveReading() {
    const reading = parseManualReading(value, negative);
    if (reading === null) { setStatus('Enter a valid temperature.'); return; }
    if (saving || !session.editableNow()) return;
    setSaving(true); setStatus('');
    try {
      const applied = applyManualReading({
        cells, focused, reading, skipProduct, recordedAt: new Date().toISOString(), rowCount: ROW_COUNT,
      });
      if (await session.commitCells(applied.cells)) {
        setFocused(applied.nextFocus);
        setStatus(applied.status);
      }
    } finally { setSaving(false); }
  }

  const entryClosed = finishRequested || pastDeadline;
  const phase = recorderPhase({
    loaded,
    storageAvailable: !!localStore && !storageUnsupported,
    state: localState,
  });

  React.useEffect(() => {
    if (entryClosed && voice.listening) void voice.stop();
  }, [entryClosed, voice.listening, voice.stop]);

  React.useEffect(() => {
    if (entryClosed && voice.listening) void voice.stop();
  }, [entryClosed, voice.listening, voice.stop]);

  return (
    <section className="recorder" aria-labelledby="reading-title" onKeyDown={handleKeyDown}>
      <h2 id="reading-title">{finishRequested ? 'Finish queued' : resumedAtLoad && localState ? 'Resume session' : 'Record a session'}</h2>
      {loaded && localStore && !finishRequested && requireKeyVerification && (
        <KeyVerificationPanel
          managers={keyTrust.managers}
          keyTrustStatus={keyTrust.keyTrustStatus}
          keyTrustMessage={keyTrust.keyTrustMessage}
          fingerprintEntry={keyTrust.fingerprintEntry}
          onFingerprintChange={keyTrust.setFingerprintEntry}
          onVerify={keyTrust.verifyAdminPublicKey}
        />
      )}
      {phase === 'loading' ? (
        <p role="status">Loading saved session…</p>
      ) : phase === 'storage-unsupported' ? (
        <StorageUnsupportedPanel />
      ) : phase === 'start' ? (
        <SessionStartPanel
          starting={starting}
          status={status}
          onStart={(previousHour) => void session.startSession(previousHour)}
        />
      ) : phase === 'finish-pending' ? (
        <FinishPendingPanel saving={saving} status={status} onRetry={session.retryUpload} />
      ) : localState ? (
        <>
          <SessionToolbar
            hourSlot={localState.hourSlot}
            canFinish={cellsHaveEntries(cells)}
            saving={saving}
            pastDeadline={pastDeadline}
            onFinish={() => void session.finishSession()}
          />
          <RecorderTable
            cells={cells}
            focused={focused}
            voiceFlash={voiceFlash}
            disabled={saving || entryClosed}
            onFocusCell={focusCell}
          />
          <RecorderControls
            focused={focused}
            value={value}
            negative={negative}
            skipProduct={skipProduct}
            saving={saving}
            entryClosed={entryClosed}
            requireKeyVerification={requireKeyVerification}
            keyTrustStatus={keyTrust.keyTrustStatus}
            voice={voice}
            voiceFlash={voiceFlash}
            voiceRejectCount={voiceRejectCount}
            status={status}
            onToggleVoice={() => void (voice.listening ? voice.stop() : voice.start())}
            onToggleNegative={() => setNegative((current) => !current)}
            onToggleSkipProduct={() => setSkipProduct((current) => !current)}
            onDigit={enterDigit}
            onBackspace={() => setValue((current) => current.slice(0, -1))}
            onClear={() => setValue('')}
            onMove={moveFocus}
            onMarkProductEmpty={() => void markProductEmpty()}
            onSave={() => void saveReading()}
          />
        </>
      ) : null}
    </section>
  );
}
