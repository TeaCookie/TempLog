import React from 'react';
import type { LocalCells } from './local-session-store';
import { READING_FIELDS, type FocusedCell } from './reading-cells';
import { fingerprintEntryReachable, type KeyTrustStatus, type TrustEntryMode } from './key-trust-state';
import type { VoiceLoadPhase, VoiceLoadProgress } from './voice-entry';

/**
 * Presentational panels for ReadingForm (issue #68 extraction). These
 * components only render props and raise callbacks: no storage, network,
 * or session-lifecycle logic lives here. Accessible names, the
 * `data-voice-*` markers, and the `.focused-cell` text are contractual
 * (browser tests drive them); layout classes changed with the keypad
 * revamp, which also added the voice loading bar (`data-voice-starting`).
 */

export function KeyVerificationPanel(props: {
  keyTrustStatus: KeyTrustStatus;
  keyTrustMessage: string;
  entryMode?: TrustEntryMode;
  fingerprintEntry: string;
  onFingerprintChange: (value: string) => void;
  onVerify: (event: React.FormEvent<HTMLFormElement>) => void;
  onRetry: () => void;
}) {
  const { keyTrustStatus, keyTrustMessage, fingerprintEntry, onFingerprintChange, onVerify, onRetry } = props;
  const entryMode = props.entryMode ?? 'full-set';
  const ownerRoot = entryMode === 'owner-root';
  // Entry stays rendered and reachable in loading/error too (#121):
  // those states show the wait/retry guidance beside the same control.
  const needsEntry = fingerprintEntryReachable(keyTrustStatus);

  // QR scanning (#138): the owner dashboard shows each fingerprint as a
  // QR code; scanning it here fills the entry from the manager's screen
  // (out-of-band) instead of hand-typing 64 hex characters per key.
  const [scanError, setScanError] = React.useState('');
  const [scanning, setScanning] = React.useState(false);
  const videoRef = React.useRef<HTMLVideoElement | null>(null);
  const streamRef = React.useRef<MediaStream | null>(null);
  const scanTimerRef = React.useRef<number | undefined>(undefined);

  const stopScan = React.useCallback(() => {
    if (scanTimerRef.current !== undefined) window.clearInterval(scanTimerRef.current);
    scanTimerRef.current = undefined;
    streamRef.current?.getTracks().forEach(track => track.stop());
    streamRef.current = null;
    setScanning(false);
  }, []);

  React.useEffect(() => () => stopScan(), [stopScan]);

  async function startScan() {
    setScanError('');
    const detectorCtor = (globalThis as {
      BarcodeDetector?: new (options?: { formats: string[] }) => { detect(source: CanvasImageSource): Promise<Array<{ rawValue: string }>> };
    }).BarcodeDetector;
    if (!detectorCtor || !navigator.mediaDevices?.getUserMedia) {
      setScanError('QR scanning is not available in this browser. Type or paste the fingerprint instead.');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      streamRef.current = stream;
      setScanning(true);
      const video = videoRef.current;
      if (!video) throw new Error('Camera preview unavailable.');
      video.srcObject = stream;
      await video.play();
      const detector = new detectorCtor({ formats: ['qr_code'] });
      scanTimerRef.current = window.setInterval(() => {
        void detector.detect(video).then(codes => {
          const raw = codes[0]?.rawValue;
          if (raw) {
            onFingerprintChange(fingerprintEntry ? `${fingerprintEntry}\n${raw}` : raw);
            stopScan();
          }
        }).catch(() => { /* transient frame errors while scanning */ });
      }, 300);
    } catch {
      stopScan();
      setScanError('Camera unavailable. Allow camera access, or type or paste the fingerprint instead.');
    }
  }

  return (
    <section className="key-verification" aria-label="Admin public key verification">
      <h3>Verify manager encryption keys</h3>
      {keyTrustStatus === 'trusted' ? (
        <p role="status">{keyTrustMessage}</p>
      ) : (
        <>
          <p>
            New sessions are encrypted for every manager key the server offers this device.
            Before recording, prove the server is offering your managers&rsquo; real keys:
          </p>
          {ownerRoot ? (
            <ol className="key-verification-steps">
              <li>Ask the owner for their signing fingerprint through a separate trusted channel &mdash; in person, on a printed sheet, or shown as a QR code on the owner&rsquo;s dashboard.</li>
              <li>Scan the QR code below, paste the fingerprint from that trusted source, or type it exactly. Do not copy values from this device or from this app: copying back what the server just downloaded proves nothing.</li>
              <li>TempLog verifies the owner-signed manager directory against that one fingerprint and remembers it on this device. Future manager changes verify automatically; it asks again only if the owner signing key changes.</li>
            </ol>
          ) : (
            <ol className="key-verification-steps">
              <li>Ask your manager for the full set of SHA-256 fingerprints through a separate trusted channel &mdash; in person, or on a printed sheet. Your manager reads them from their own dashboard.</li>
              <li>Type every fingerprint below exactly as given, or scan/paste them from that trusted source. Do not copy values from this device or from this app: typing back what the server just downloaded proves nothing.</li>
              <li>TempLog compares what you typed with the downloaded keys and remembers the set on this device. It asks again only if the set changes.</li>
            </ol>
          )}
          {keyTrustStatus === 'changed' && <p role="alert">{keyTrustMessage}</p>}
          {keyTrustStatus === 'error' && <p role="alert">{keyTrustMessage}</p>}
          {needsEntry && (
            <>
              <form onSubmit={onVerify}>
                <label htmlFor="admin-public-key-fingerprint">
                  {ownerRoot ? 'Owner signing fingerprint from the owner' : 'Manager fingerprints from your manager (all managers)'}
                </label>
                <input id="admin-public-key-fingerprint" autoComplete="off" spellCheck={false}
                  value={fingerprintEntry} onChange={(event) => onFingerprintChange(event.target.value)} required />
                <button type="submit">
                  {ownerRoot
                    ? (keyTrustStatus === 'changed' ? 'Verify changed owner fingerprint' : 'Verify owner fingerprint')
                    : (keyTrustStatus === 'changed' ? 'Verify changed fingerprint set' : 'Verify fingerprint set')}
                </button>
                <button type="button" onClick={() => scanning ? stopScan() : void startScan()}>
                  {scanning ? 'Stop scanning' : 'Scan QR code'}
                </button>
                <video ref={videoRef} aria-label="QR scanner camera" muted playsInline hidden={!scanning} />
                {scanError && <p role="alert">{scanError}</p>}
                {keyTrustStatus === 'unverified' && keyTrustMessage && <p role="status">{keyTrustMessage}</p>}
                {keyTrustStatus === 'loading' && (
                  <p role="status">{keyTrustMessage || 'Loading manager public keys…'}</p>
                )}
              </form>
              {keyTrustStatus === 'error' && (
                <button type="button" onClick={onRetry}>Retry loading manager keys</button>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}

export function StorageUnsupportedPanel() {
  return (
    <section className="session-start" aria-label="Session start unavailable">
      <p role="alert">This browser cannot encrypt local session data. Update your browser to continue. Recording is unavailable without encrypted local storage.</p>
    </section>
  );
}

export function SessionStartPanel(props: {
  starting: boolean;
  status: string;
  onStart: (previousHour: boolean) => void;
}) {
  return (
    <section className="session-start" aria-label="Start a session">
      <p>Choose the hour when this session starts. The server assigns the hour slot when you start.</p>
      <div className="session-toolbar">
        <button type="button" disabled={props.starting} onClick={() => props.onStart(false)}>
          {props.starting ? 'Starting…' : 'Start session'}
        </button>
        <button type="button" disabled={props.starting} onClick={() => props.onStart(true)}>
          Use previous hour
        </button>
      </div>
      {props.status && <p role="status">{props.status}</p>}
    </section>
  );
}

export function FinishPendingPanel(props: {
  saving: boolean;
  status: string;
  onRetry: () => void;
}) {
  return (
    <section className="finish-pending" aria-label="Finish queued">
      <p>This session is finished on this phone. Its encrypted copy stays here until the server confirms the upload.</p>
      <button type="button" disabled={props.saving} onClick={props.onRetry}>
        Retry upload
      </button>
      {props.status && <p role="status">{props.status}</p>}
    </section>
  );
}

export function SessionToolbar(props: {
  hourSlot: string;
  canFinish: boolean;
  saving: boolean;
  pastDeadline: boolean;
  onFinish: () => void;
}) {
  return (
    <>
      <div className="session-toolbar" aria-label="Session controls">
        <p>Hour: <time dateTime={props.hourSlot}>{new Date(props.hourSlot).toLocaleString()}</time></p>
        <button type="button" disabled={props.saving || !props.canFinish} onClick={props.onFinish}>
          {props.saving ? 'Saving…' : 'Finish'}
        </button>
      </div>
      {props.pastDeadline && (
        <p role="status">This session reached its two-hour deadline. Finish to upload the readings recorded in time.</p>
      )}
    </>
  );
}

export function RecorderTable(props: {
  cells: LocalCells;
  focused: FocusedCell;
  voiceFlash: boolean;
  disabled: boolean;
  onFocusCell: (cell: FocusedCell) => void;
}) {
  const { cells, focused, voiceFlash, disabled, onFocusCell } = props;
  const cellRefs = React.useRef(new Map<string, HTMLButtonElement>());
  // Keep the focused cell visible inside the wrapped table (#132):
  // auto-advance, arrow keys, D-pad, and taps all change `focused`, and
  // 'nearest' scrolls only the table box, never the page.
  React.useEffect(() => {
    const element = cellRefs.current.get(focused.row + ':' + focused.field);
    if (element && typeof element.scrollIntoView === 'function') {
      element.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }, [focused]);
  return (
    <div className="recorder-table-wrap">
      <table className="recorder-table" aria-label="50 numbered temperature rows">
        <thead>
          <tr><th scope="col">#</th><th scope="col">Temp</th><th scope="col">Product</th></tr>
        </thead>
        <tbody>
          {cells.map((row, rowIndex) => (
            <tr key={rowIndex}>
              <th scope="row">{rowIndex + 1}</th>
              {READING_FIELDS.map((field) => {
                const selected = focused.row === rowIndex && focused.field === field;
                const recorded = row[field];
                return (
                  <td key={field}>
                    <button
                      type="button"
                      disabled={disabled}
                      ref={(element) => {
                        const key = rowIndex + ':' + field;
                        if (element) cellRefs.current.set(key, element);
                        else cellRefs.current.delete(key);
                      }}
                      className={'recorder-cell' + (selected ? ' is-focused' : '') + (selected && voiceFlash ? ' is-voice-rejected' : '')}
                      aria-label={'Row ' + (rowIndex + 1) + ' ' + (field === 'temp' ? 'temperature' : 'product') + (recorded?.state === 'value' ? ': ' + recorded.value + ' degrees' : recorded?.state === 'empty' ? ': empty' : ': not recorded')}
                      aria-pressed={selected}
                      onClick={() => onFocusCell({ row: rowIndex, field })}
                    >
                      {recorded?.state === 'value' ? recorded.value.toFixed(1) + '°' : recorded?.state === 'empty' ? 'Empty' : '—'}
                    </button>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export interface RecorderControlsVoice {
  listening: boolean;
  starting: boolean;
  loadPhase: VoiceLoadPhase;
  loadProgress: VoiceLoadProgress | null;
  supported: boolean;
  testMode: boolean;
  error: string;
}

function formatMegabytes(bytes: number): string {
  return (bytes / 1_000_000).toFixed(1);
}

/** Human line for the voice-engine loading bar, per start phase. */
function voiceLoadStatus(phase: VoiceLoadPhase, progress: VoiceLoadProgress | null): string {
  switch (phase) {
    case 'downloading-model': {
      if (!progress) return 'Downloading voice model…';
      if (progress.totalBytes) {
        const percent = Math.min(100, Math.round((progress.receivedBytes / progress.totalBytes) * 100));
        return `Downloading voice model… ${formatMegabytes(progress.receivedBytes)} of ${formatMegabytes(progress.totalBytes)} MB (${percent}%)`;
      }
      return `Downloading voice model… ${formatMegabytes(progress.receivedBytes)} MB`;
    }
    case 'loading-model':
      return 'Preparing voice engine…';
    case 'microphone':
      return 'Waiting for microphone…';
    case 'script':
    default:
      return 'Loading voice engine…';
  }
}

export function RecorderControls(props: {
  focused: FocusedCell;
  focusedCellRecorded: boolean;
  value: string;
  negative: boolean;
  skipProduct: boolean;
  saving: boolean;
  entryClosed: boolean;
  requireKeyVerification: boolean;
  keyTrustStatus: KeyTrustStatus;
  voice: RecorderControlsVoice;
  voiceFlash: boolean;
  voiceRejectCount: number;
  status: string;
  onToggleVoice: () => void;
  onToggleNegative: () => void;
  onToggleSkipProduct: () => void;
  onDigit: (key: string) => void;
  onBackspace: () => void;
  onClear: () => void;
  onMove: (rowDelta: number, fieldDelta: number) => void;
  onMarkProductEmpty: () => void;
  onSave: () => void;
}) {
  const {
    focused, focusedCellRecorded, value, negative, skipProduct, saving, entryClosed,
    requireKeyVerification, keyTrustStatus, voice, voiceFlash, voiceRejectCount, status,
  } = props;
  const controlsDisabled = saving || entryClosed;
  const saveDisabled = controlsDisabled || (requireKeyVerification && keyTrustStatus !== 'trusted');
  // Clear (#132): with a recorded cell it wipes the cell back to
  // untouched, so it is gated like Save; with only a draft it just
  // empties the draft.
  const clearDisabled = controlsDisabled
    || (value === '' && !focusedCellRecorded)
    || (focusedCellRecorded && saveDisabled);
  // Numpad decision (#132): keep the pad, slimmer and collapsible. It
  // stays the correction path when voice is unavailable or rejects a
  // reading; remove it only together with a replacement entry path.
  const [numpadOpen, setNumpadOpen] = React.useState(true);
  const loadPercent = voice.loadPhase === 'downloading-model' && voice.loadProgress?.totalBytes
    ? Math.min(100, Math.round((voice.loadProgress.receivedBytes / voice.loadProgress.totalBytes) * 100))
    : null;
  return (
    <div className="recorder-controls" aria-label="Reading controls">
      <p className="focused-cell">{'Row ' + (focused.row + 1) + ' · ' + (focused.field === 'temp' ? 'Temp' : 'Product')}</p>
      <div className="voice-entry-wrap">
        <button type="button"
          className={'voice-entry' + (voice.listening ? ' is-listening' : '') + (voiceFlash ? ' is-rejected' : '')}
          aria-pressed={voice.listening}
          aria-label={voice.listening ? 'Stop voice entry' : voice.starting ? 'Cancel voice loading' : 'Start voice entry'}
          data-voice-listening={voice.listening ? 'true' : 'false'}
          data-voice-starting={voice.starting ? 'true' : 'false'}
          data-voice-reject-count={voiceRejectCount}
          disabled={entryClosed || (!voice.supported && !voice.testMode && !voice.listening && !voice.starting)}
          onClick={props.onToggleVoice}>
          {voice.listening ? 'Stop voice entry' : voice.starting ? 'Cancel voice loading' : 'Start voice entry'}
        </button>
        {voice.starting && !voice.listening && (
          <div className="voice-loading">
            <div className={'voice-progress' + (loadPercent === null ? ' is-indeterminate' : '')}
              role="progressbar" aria-label="Voice engine loading"
              aria-valuemin={0} aria-valuemax={100}
              {...(loadPercent === null ? {} : { 'aria-valuenow': loadPercent })}>
              <div className="voice-progress-fill"
                style={loadPercent === null ? undefined : { width: loadPercent + '%' }} />
            </div>
            <p role="status">{voiceLoadStatus(voice.loadPhase, voice.loadProgress)}</p>
          </div>
        )}
        {!voice.supported && !voice.testMode && !voice.listening && !voice.starting && (
          <p className="voice-hint">On-device voice entry is unavailable in this browser. You can still tap cells and use the numpad.</p>
        )}
        {voice.error && <p role="alert" className="voice-error">{voice.error}</p>}
      </div>
      <div className="entry-panel">
        <output className="numpad-display" aria-label="Temperature entry">{value || '0.0'}</output>
        <div className="entry-toggles">
          <button type="button" className="sign-toggle" disabled={controlsDisabled} aria-pressed={negative} onClick={props.onToggleNegative}>
            {'Negative: ' + (negative ? 'On' : 'Off')}
          </button>
          <button type="button" className="sign-toggle" disabled={controlsDisabled} aria-pressed={skipProduct} onClick={props.onToggleSkipProduct}>
            {'Skip product: ' + (skipProduct ? 'On' : 'Off')}
          </button>
        </div>
        <button type="button" className="keypad-toggle" disabled={controlsDisabled} aria-expanded={numpadOpen}
          onClick={() => setNumpadOpen((open) => !open)}>
          {numpadOpen ? 'Hide keypad' : 'Show keypad'}
        </button>
        <div className={'keypad' + (numpadOpen ? '' : ' keypad-collapsed')}>
          {numpadOpen && (
            <div className="numpad" aria-label="Number pad">
              {['1', '2', '3', '4', '5', '6', '7', '8', '9', '.', '0', '⌫'].map((key) => (
                <button key={key} type="button" disabled={controlsDisabled} aria-label={key === '⌫' ? 'Backspace' : key}
                  onClick={() => key === '⌫' ? props.onBackspace() : props.onDigit(key)}>
                  {key}
                </button>
              ))}
            </div>
          )}
          <div className="dpad" aria-label="Move between cells">
            <button type="button" className="dpad-up" disabled={controlsDisabled} onClick={() => props.onMove(-1, 0)} aria-label="Previous row">↑</button>
            <button type="button" className="dpad-left" disabled={controlsDisabled} onClick={() => props.onMove(0, -1)} aria-label="Previous cell">←</button>
            <span className="dpad-center" aria-hidden="true">{focused.row + 1}</span>
            <button type="button" className="dpad-right" disabled={controlsDisabled} onClick={() => props.onMove(0, 1)} aria-label="Next cell">→</button>
            <button type="button" className="dpad-down" disabled={controlsDisabled} onClick={() => props.onMove(1, 0)} aria-label="Next row">↓</button>
          </div>
        </div>
        <div className="recorder-actions">
          <button type="button" disabled={clearDisabled} onClick={props.onClear}>Clear</button>
          {focused.field === 'product' && (
            <button type="button" disabled={saveDisabled}
              onClick={props.onMarkProductEmpty}>Mark empty & next</button>
          )}
          <button type="button" className="save-next" disabled={saveDisabled}
            onClick={props.onSave}>{saving ? 'Saving…' : 'Save & next'}</button>
        </div>
      </div>
      <p role="status">{status}</p>
    </div>
  );
}
