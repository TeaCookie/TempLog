import React from 'react';
import { cellsHaveEntries } from './reading-cells';
import {
  FinishPendingPanel,
  KeyVerificationPanel,
  RecorderControls,
  RecorderTable,
  SessionStartPanel,
  SessionToolbar,
  StorageUnsupportedPanel,
} from './reading-form-view';
import { recorderPhase, recorderTitle } from './recorder-session-state';
import { useRecorderSession, type RecorderSessionCallbacks } from './use-recorder-session';
import { useAdminKeyTrust } from './use-admin-key-trust';
import { useReadingEntry } from './use-reading-entry';
import { useReadingVoice } from './use-reading-voice';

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
 * - manual entry state and handlers: useReadingEntry, over the pure
 *   validation/cell-update/focus rules in reading-cells.ts and the pure
 *   keyboard/queue rules in reading-entry.ts;
 * - voice (#19): useReadingVoice wires the voice-entry.ts controller to
 *   the same commit path, including the dev `__templogVoiceTest` seam.
 *
 * This component only composes those pieces and picks the top-level
 * display phase; it owns no entry, voice, or session state of its own.
 */
export function ReadingForm({ requireKeyVerification = false }: { requireKeyVerification?: boolean }) {
  const sessionCallbacksRef = React.useRef<RecorderSessionCallbacks | undefined>(undefined);

  const keyTrust = useAdminKeyTrust(requireKeyVerification);
  const session = useRecorderSession({
    getUploadRecipients: keyTrust.getUploadRecipients,
    keyTrustStatus: keyTrust.keyTrustStatus,
    callbacksRef: sessionCallbacksRef,
  });
  const {
    localStore, loaded, storageUnsupported, localState, cells, finishRequested,
    pastDeadline, resumedAtLoad, starting, saving, status,
  } = session;

  const entry = useReadingEntry(session);
  // Entry resets the session hook asks for after local commits / Finish wipe.
  sessionCallbacksRef.current = {
    onCommitted: entry.onCommitted,
    onSessionCleared: entry.onSessionCleared,
  };

  const entryClosed = finishRequested || pastDeadline;
  const { voice, voiceFlash, voiceRejectCount } = useReadingVoice(session, entry, entryClosed);

  const phase = recorderPhase({
    loaded,
    storageAvailable: !!localStore && !storageUnsupported,
    state: localState,
  });

  return (
    <section className="recorder" aria-labelledby="reading-title" onKeyDown={entry.handleKeyDown}>
      <h2 id="reading-title">{recorderTitle({ finishRequested, resumedAtLoad, state: localState })}</h2>
      {!finishRequested && requireKeyVerification && (
        <KeyVerificationPanel
          keyTrustStatus={keyTrust.keyTrustStatus}
          keyTrustMessage={keyTrust.keyTrustMessage}
          entryMode={keyTrust.entryMode}
          fingerprintEntry={keyTrust.fingerprintEntry}
          onFingerprintChange={keyTrust.setFingerprintEntry}
          onVerify={keyTrust.verifyAdminPublicKey}
          onRetry={keyTrust.retryManagerKeyLoad}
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
            focused={entry.focused}
            voiceFlash={voiceFlash}
            disabled={saving || entryClosed}
            onFocusCell={entry.focusCell}
          />
          <RecorderControls
            focused={entry.focused}
            focusedCellRecorded={cells[entry.focused.row][entry.focused.field] !== undefined}
            value={entry.value}
            negative={entry.negative}
            skipProduct={entry.skipProduct}
            saving={saving}
            entryClosed={entryClosed}
            requireKeyVerification={requireKeyVerification}
            keyTrustStatus={keyTrust.keyTrustStatus}
            voice={voice}
            voiceFlash={voiceFlash}
            voiceRejectCount={voiceRejectCount}
            status={status}
            onToggleVoice={() => void ((voice.listening || voice.starting) ? voice.stop() : voice.start())}
            onToggleNegative={entry.toggleNegative}
            onToggleSkipProduct={entry.toggleSkipProduct}
            onDigit={entry.enterDigit}
            onBackspace={entry.backspace}
            onClear={() => void entry.clearCell()}
            onMove={entry.moveFocus}
            onMarkProductEmpty={() => void entry.markProductEmpty()}
            onSave={() => void entry.saveReading()}
          />
        </>
      ) : null}
    </section>
  );
}
