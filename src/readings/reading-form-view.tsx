import React from 'react';
import type { LocalCells } from './local-session-store';
import { READING_FIELDS, type FocusedCell } from './reading-cells';
import { fingerprintEntryReachable, type KeyTrustStatus } from './key-trust-state';

/**
 * Presentational panels for ReadingForm (issue #68 extraction). These
 * components only render props and raise callbacks: no storage, network,
 * or session-lifecycle logic lives here, and every class name, ARIA
 * attribute, and `data-voice-*` marker matches the pre-refactor markup.
 */

export function KeyVerificationPanel(props: {
  keyTrustStatus: KeyTrustStatus;
  keyTrustMessage: string;
  fingerprintEntry: string;
  onFingerprintChange: (value: string) => void;
  onVerify: (event: React.FormEvent<HTMLFormElement>) => void;
  onRetry: () => void;
}) {
  const { keyTrustStatus, keyTrustMessage, fingerprintEntry, onFingerprintChange, onVerify, onRetry } = props;
  // Entry stays rendered and reachable in loading/error too (#121):
  // those states show the wait/retry guidance beside the same control.
  const needsEntry = fingerprintEntryReachable(keyTrustStatus);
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
          <ol className="key-verification-steps">
            <li>Ask your manager for the full set of SHA-256 fingerprints through a separate trusted channel &mdash; in person, or on a printed sheet. Your manager reads them from their own dashboard.</li>
            <li>Type every fingerprint below exactly as given. Do not copy values from this device or from this app: typing back what the server just downloaded proves nothing.</li>
            <li>TempLog compares what you typed with the downloaded keys and remembers the set on this device. It asks again only if the set changes.</li>
          </ol>
          {keyTrustStatus === 'changed' && <p role="alert">{keyTrustMessage}</p>}
          {keyTrustStatus === 'error' && <p role="alert">{keyTrustMessage}</p>}
          {needsEntry && (
            <>
              <form onSubmit={onVerify}>
                <label htmlFor="admin-public-key-fingerprint">Manager fingerprints from your manager (all managers)</label>
                <input id="admin-public-key-fingerprint" autoComplete="off" spellCheck={false}
                  value={fingerprintEntry} onChange={(event) => onFingerprintChange(event.target.value)} required />
                <button type="submit">{keyTrustStatus === 'changed' ? 'Verify changed fingerprint set' : 'Verify fingerprint set'}</button>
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
  supported: boolean;
  testMode: boolean;
  error: string;
}

export function RecorderControls(props: {
  focused: FocusedCell;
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
    focused, value, negative, skipProduct, saving, entryClosed,
    requireKeyVerification, keyTrustStatus, voice, voiceFlash, voiceRejectCount, status,
  } = props;
  const controlsDisabled = saving || entryClosed;
  const saveDisabled = controlsDisabled || (requireKeyVerification && keyTrustStatus !== 'trusted');
  return (
    <div className="recorder-controls" aria-label="Reading controls">
      <p className="focused-cell">{'Row ' + (focused.row + 1) + ' · ' + (focused.field === 'temp' ? 'Temp' : 'Product')}</p>
      <button type="button"
        className={'voice-entry' + (voice.listening ? ' is-listening' : '') + (voiceFlash ? ' is-rejected' : '')}
        aria-pressed={voice.listening}
        aria-label={voice.listening ? 'Stop voice entry' : 'Start voice entry'}
        data-voice-listening={voice.listening ? 'true' : 'false'}
        data-voice-reject-count={voiceRejectCount}
        disabled={entryClosed || (!voice.supported && !voice.testMode && !voice.listening)}
        onClick={props.onToggleVoice}>
        {voice.listening ? 'Stop voice entry' : 'Start voice entry'}
      </button>
      {!voice.supported && !voice.testMode && !voice.listening && (
        <p className="voice-hint">On-device voice entry is unavailable in this browser. You can still tap cells and use the numpad.</p>
      )}
      {voice.error && <p role="alert" className="voice-error">{voice.error}</p>}
      <output className="numpad-display" aria-label="Temperature entry">{value || '0.0'}</output>
      <button type="button" className="sign-toggle" disabled={controlsDisabled} aria-pressed={negative} onClick={props.onToggleNegative}>
        {'Negative: ' + (negative ? 'On' : 'Off')}
      </button>
      <button type="button" className="sign-toggle" disabled={controlsDisabled} aria-pressed={skipProduct} onClick={props.onToggleSkipProduct}>
        {'Skip product: ' + (skipProduct ? 'On' : 'Off')}
      </button>
      <div className="numpad" aria-label="Number pad">
        {['1', '2', '3', '4', '5', '6', '7', '8', '9', '.', '0', '⌫'].map((key) => (
          <button key={key} type="button" disabled={controlsDisabled} aria-label={key === '⌫' ? 'Backspace' : key}
            onClick={() => key === '⌫' ? props.onBackspace() : props.onDigit(key)}>
            {key}
          </button>
        ))}
      </div>
      <div className="recorder-actions">
        {skipProduct && focused.field === 'product' && (
          <button type="button" disabled={saveDisabled}
            onClick={props.onMarkProductEmpty}>Mark empty & next</button>
        )}
        <button type="button" disabled={controlsDisabled} onClick={() => props.onMove(0, -1)} aria-label="Previous cell">←</button>
        <button type="button" disabled={controlsDisabled} onClick={() => props.onMove(-1, 0)} aria-label="Previous row">↑</button>
        <button type="button" disabled={controlsDisabled} onClick={() => props.onMove(1, 0)} aria-label="Next row">↓</button>
        <button type="button" disabled={controlsDisabled} onClick={() => props.onMove(0, 1)} aria-label="Next cell">→</button>
        <button type="button" disabled={controlsDisabled} onClick={props.onClear}>Clear</button>
        <button type="button" disabled={saveDisabled}
          onClick={props.onSave}>{saving ? 'Saving…' : 'Save & next'}</button>
      </div>
      <p role="status">{status}</p>
    </div>
  );
}
