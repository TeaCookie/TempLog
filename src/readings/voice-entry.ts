import { useCallback, useEffect, useRef, useState } from 'react';
import { parseReading } from '../number-parser.ts';
import type { CellChange, LocalCells, ReadingField, RecordedCell } from './local-session-store.ts';

/**
 * Continuous on-device voice entry for the recorder form (issue #19).
 *
 * Contract for callers — preserve this surface when ReadingForm is reworked
 * (issues #67/#68): one mic tap calls `start()`, a second tap (or unmount /
 * session close) calls `stop()`, each recognized number arrives through
 * `onNumber(value, transcript)` with the sign already applied, and each
 * unrecognized non-empty utterance arrives through `onReject(transcript)`
 * so the caller can flash the focused cell and play the rejection sound.
 * `supported` says whether this browser exposes the microphone APIs the
 * on-device recognizer needs; `listening` mirrors continuous listening.
 * Audio never leaves the device: recognition is the Vosk proof code
 * (proofs/vosk-recognition.html) running locally with a number grammar.
 *
 * Test seam (not a user-facing mode): `injectWords()` feeds a typed word
 * sequence through the same classify/dispatch path in place of the mic.
 * It only acts while listening. In dev builds ReadingForm also exposes
 * `window.__templogVoiceTest` ({ start, stop, injectWords, isListening })
 * built on these methods so browser tests can drive entry without a mic;
 * its `start` passes `{ typedTestMode: true }` to skip the real recognizer.
 */

export type VoiceFocusedCell = { row: number; field: ReadingField };

export interface VoiceEntryHandlers {
  /** Called for each recognized number; `value` already includes its sign. */
  onNumber: (value: number, transcript: string) => void | Promise<void>;
  /** Called for each non-empty utterance that is not a number. */
  onReject: (transcript: string) => void;
  /** Current sign toggle, consulted for every utterance. */
  getNegativeOn: () => boolean;
}

export interface VoiceEntryState {
  listening: boolean;
  starting: boolean;
  supported: boolean;
  testMode: boolean;
  mode: 'none' | 'vosk' | 'typed';
  error: string;
}

export interface VoiceEntryOptions {
  /** Allow typed-word injection as the listening source when no mic runs. */
  testMode?: boolean;
  /** Override mic support detection (tests). */
  supported?: boolean;
  onStateChange?: (state: VoiceEntryState) => void;
}

export interface VoiceStartOptions {
  /** TEST ONLY (requires testMode): listen for typed words instead of the mic. */
  typedTestMode?: boolean;
}

export interface VoiceEntryController {
  readonly supported: boolean;
  readonly testMode: boolean;
  readonly listening: boolean;
  readonly state: VoiceEntryState;
  start(options?: VoiceStartOptions): Promise<void>;
  stop(): Promise<void>;
  /** TEST ONLY: feed typed words in place of recognized speech. */
  injectWords(words: string): boolean;
  dispose(): void;
}

export interface UseVoiceEntryResult {
  supported: boolean;
  testMode: boolean;
  listening: boolean;
  error: string;
  start: (options?: VoiceStartOptions) => Promise<void>;
  stop: () => Promise<void>;
  /** TEST ONLY: feed typed words in place of recognized speech. */
  injectWords: (words: string) => boolean;
}

export type VoiceClassification =
  | { kind: 'number'; value: number; transcript: string }
  | { kind: 'reject'; transcript: string }
  | { kind: 'ignore' };

const FIELDS: ReadingField[] = ['temp', 'product'];

/** Grammar used by the Vosk proof: number words only, plus `[unk]`. */
export const VOICE_GRAMMAR_WORDS = [
  'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine',
  'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen',
  'seventeen', 'eighteen', 'nineteen', 'twenty', 'thirty', 'forty', 'fifty',
  'sixty', 'point', 'negative', 'positive', '[unk]',
] as const;

export const VOSK_SCRIPT_URL = '/vendor/vosk.js';
export const VOSK_MODEL_URL = '/vendor/vosk-model-small-en-us-0.15.tar.gz';

/**
 * Classify one recognized (or typed) utterance. Empty input is silence and
 * is ignored; any other non-empty input that the number parser rejects is
 * a rejection the caller must acknowledge with sound and a flash.
 */
export function classifyVoiceWords(words: string, negativeOn: boolean): VoiceClassification {
  const transcript = words.trim();
  if (!transcript) return { kind: 'ignore' };
  const value = parseReading(transcript, negativeOn);
  if (value === null) return { kind: 'reject', transcript };
  return { kind: 'number', value, transcript };
}

function appendCell(previous: RecordedCell | undefined, change: CellChange): RecordedCell {
  const history = [...(previous?.history ?? []), change];
  return change.state === 'value' ? { state: 'value', value: change.value, history } : { state: 'empty', history };
}

function cellAt(index: number, rowCount: number): VoiceFocusedCell {
  const bounded = Math.max(0, Math.min(rowCount * FIELDS.length - 1, index));
  return { row: Math.floor(bounded / FIELDS.length), field: FIELDS[bounded % FIELDS.length] };
}

export interface VoiceSaveResult {
  cells: LocalCells;
  nextFocus: VoiceFocusedCell;
  status: string;
}

/**
 * Pure voice save + advance, mirroring the manual Save & next rules:
 * temp -> product -> next row, and with skip-product on, a temp value also
 * marks that row's product empty and moves straight to the next row temp.
 */
export function applyVoiceNumber(args: {
  cells: LocalCells;
  focused: VoiceFocusedCell;
  value: number;
  skipProduct: boolean;
  recordedAt: string;
  rowCount?: number;
}): VoiceSaveResult {
  const rowCount = args.rowCount ?? args.cells.length;
  const { focused, value, skipProduct, recordedAt } = args;
  let cells = args.cells.map((row, rowIndex) => rowIndex === focused.row
    ? { ...row, [focused.field]: appendCell(row[focused.field], { state: 'value', value, recordedAt }) }
    : row);
  const lastIndex = rowCount * FIELDS.length - 1;
  const index = focused.row * FIELDS.length + FIELDS.indexOf(focused.field);

  if (skipProduct && focused.field === 'temp') {
    cells = cells.map((row, rowIndex) => rowIndex === focused.row
      ? { ...row, product: appendCell(row.product, { state: 'empty', recordedAt }) }
      : row);
    if (focused.row < rowCount - 1) {
      return {
        cells,
        nextFocus: { row: focused.row + 1, field: 'temp' },
        status: 'Temperature saved on this phone, product marked empty. Next row selected.',
      };
    }
    return {
      cells,
      nextFocus: { row: focused.row, field: 'product' },
      status: 'Temperature saved on this phone, product marked empty. All 50 rows are complete.',
    };
  }

  if (index < lastIndex) {
    return { cells, nextFocus: cellAt(index + 1, rowCount), status: 'Reading saved on this phone. Next cell selected.' };
  }
  return { cells, nextFocus: focused, status: 'Reading saved on this phone. All 50 rows are complete.' };
}

export interface RejectOscillatorLike {
  type: string;
  frequency: { value: number };
  connect: (destination: unknown) => void;
  start: (when?: number) => void;
  stop: (when?: number) => void;
}
export interface RejectGainLike {
  gain: {
    value: number;
    setValueAtTime: (value: number, when: number) => void;
    exponentialRampToValueAtTime: (value: number, when: number) => void;
  };
  connect: (destination: unknown) => void;
}
export interface RejectAudioContextLike {
  readonly destination: unknown;
  readonly currentTime: number;
  readonly state?: string;
  createOscillator: () => RejectOscillatorLike;
  createGain: () => RejectGainLike;
  resume?: () => Promise<void> | void;
}

function defaultRejectContext(): RejectAudioContextLike | null {
  if (typeof globalThis.window === 'undefined') return null;
  const ctor = (globalThis.window as unknown as {
    AudioContext?: new () => RejectAudioContextLike;
    webkitAudioContext?: new () => RejectAudioContextLike;
  }).AudioContext ?? (globalThis.window as unknown as {
    webkitAudioContext?: new () => RejectAudioContextLike;
  }).webkitAudioContext;
  return ctor ? new ctor() : null;
}

/**
 * Short double beep for an unrecognized utterance. Returns false when no
 * audio context is available; callers still flash the focused cell.
 */
export function playRejectSound(makeContext: () => RejectAudioContextLike | null = defaultRejectContext): boolean {
  try {
    const context = makeContext();
    if (!context) return false;
    if (context.state === 'suspended') void context.resume?.();
    const start = context.currentTime;
    for (const offset of [0, 0.35]) {
      const osc = context.createOscillator();
      osc.type = 'square';
      osc.frequency.value = 180;
      const gain = context.createGain();
      gain.gain.setValueAtTime(0.15, start + offset);
      gain.gain.exponentialRampToValueAtTime(0.001, start + offset + 0.25);
      osc.connect(gain);
      gain.connect(context.destination);
      osc.start(start + offset);
      osc.stop(start + offset + 0.3);
    }
    return true;
  } catch {
    return false;
  }
}

interface VoskRecognizerLike {
  on: (event: string, listener: (message: { result?: { text?: string; partial?: string } }) => void) => void;
  acceptWaveform: (buffer: AudioBuffer) => void;
  retrieveFinalResult: () => void;
  remove: () => void;
}
interface VoskModelLike {
  ready: boolean;
  KaldiRecognizer: new (sampleRate: number, grammar?: string) => VoskRecognizerLike;
}
interface VoskGlobalLike {
  createModel: (url: string) => Promise<VoskModelLike>;
}

function voskGlobal(): VoskGlobalLike | undefined {
  return (globalThis as { Vosk?: VoskGlobalLike }).Vosk;
}

function loadVoskScript(): Promise<VoskGlobalLike> {
  const existing = voskGlobal();
  if (existing) return Promise.resolve(existing);
  if (typeof document === 'undefined') return Promise.reject(new Error('On-device voice is unavailable in this browser.'));
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = VOSK_SCRIPT_URL;
    script.onload = () => {
      const loaded = voskGlobal();
      if (loaded) resolve(loaded);
      else reject(new Error('On-device voice files could not be loaded.'));
    };
    script.onerror = () => reject(new Error('On-device voice files are unavailable.'));
    document.head.appendChild(script);
  });
}

function hasMicApis(): boolean {
  if (typeof globalThis.navigator === 'undefined') return false;
  try {
    const nav = globalThis.navigator as Navigator & { webkitAudioContext?: unknown };
    const win = globalThis as { AudioContext?: unknown; webkitAudioContext?: unknown };
    return Boolean(nav.mediaDevices?.getUserMedia) && Boolean(win.AudioContext ?? win.webkitAudioContext ?? nav.webkitAudioContext);
  } catch {
    return false;
  }
}

function defaultTestMode(): boolean {
  try {
    const meta = import.meta as { env?: { DEV?: boolean } };
    return Boolean(meta.env?.DEV);
  } catch {
    return false;
  }
}

/** Create the framework-free voice controller; `useVoiceEntry` wraps it. */
export function createVoiceEntryController(
  handlers: VoiceEntryHandlers,
  options: VoiceEntryOptions = {},
): VoiceEntryController {
  const supported = options.supported ?? hasMicApis();
  const testMode = options.testMode ?? defaultTestMode();
  const state: VoiceEntryState = {
    listening: false, starting: false, supported, testMode, mode: 'none', error: '',
  };
  let disposed = false;
  let generation = 0;
  let startingPromise: Promise<void> | null = null;
  let context: AudioContext | undefined;
  let stream: MediaStream | undefined;
  let source: MediaStreamAudioSourceNode | undefined;
  let node: ScriptProcessorNode | undefined;
  let recognizer: VoskRecognizerLike | undefined;

  function notify() {
    options.onStateChange?.({ ...state });
  }

  function handleWords(raw: string): boolean {
    if (disposed || !state.listening) return false;
    const classified = classifyVoiceWords(raw, handlers.getNegativeOn());
    if (classified.kind === 'ignore') return false;
    if (classified.kind === 'reject') {
      handlers.onReject(classified.transcript);
      return true;
    }
    try {
      void Promise.resolve(handlers.onNumber(classified.value, classified.transcript)).catch(() => undefined);
    } catch { /* The save path reports failures through its own status. */ }
    return true;
  }

  function cleanupAudio(): void {
    try { node?.disconnect(); } catch { /* already disconnected */ }
    try { source?.disconnect(); } catch { /* already disconnected */ }
    stream?.getTracks().forEach((track) => track.stop());
    const closing = recognizer;
    if (closing) {
      try { closing.retrieveFinalResult(); } catch { /* recognizer already gone */ }
      window.setTimeout(() => { try { closing.remove(); } catch { /* already removed */ } }, 1000);
    }
    node = source = stream = recognizer = undefined;
    if (context && context.state !== 'closed') void context.close().catch(() => undefined);
    context = undefined;
  }

  async function startReal(gen: number): Promise<void> {
    const Vosk = await loadVoskGlobalWithScript();
    if (gen !== generation || disposed) return;
    const grammar = JSON.stringify(VOICE_GRAMMAR_WORDS);
    const model = await Vosk.createModel(VOSK_MODEL_URL);
    if (gen !== generation || disposed) return;
    if (!model.ready) throw new Error('On-device voice model did not load.');
    const AudioCtor = (globalThis as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext })
      .AudioContext ?? (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtor || !globalThis.navigator.mediaDevices?.getUserMedia) {
      throw new Error('On-device voice is unavailable in this browser.');
    }
    const audioContext = new AudioCtor();
    context = audioContext;
    const mediaStream = await globalThis.navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    });
    stream = mediaStream;
    if (gen !== generation || disposed) { cleanupAudio(); return; }
    const rec = new model.KaldiRecognizer(audioContext.sampleRate, grammar);
    recognizer = rec;
    rec.on('result', (message) => {
      const text = message.result?.text?.trim();
      if (text) handleWords(text);
    });
    const mediaSource = audioContext.createMediaStreamSource(mediaStream);
    source = mediaSource;
    const processor = audioContext.createScriptProcessor(4096, 1, 1);
    node = processor;
    processor.onaudioprocess = (event) => {
      if (gen === generation) rec.acceptWaveform(event.inputBuffer);
    };
    mediaSource.connect(processor);
    processor.connect(audioContext.destination);
    if (gen !== generation || disposed) { cleanupAudio(); return; }
    state.mode = 'vosk';
    state.listening = true;
    state.error = '';
  }

  async function loadVoskGlobalWithScript(): Promise<VoskGlobalLike> {
    return loadVoskScript();
  }

  async function start(startOptions?: VoiceStartOptions): Promise<void> {
    if (state.listening) return;
    if (startingPromise) return startingPromise;
    if (disposed) return;
    const gen = ++generation;
    state.starting = true;
    notify();
    startingPromise = (async () => {
      try {
        if (startOptions?.typedTestMode && testMode) {
          state.mode = 'typed';
          state.listening = true;
          state.error = '';
        } else if (supported || voskGlobal()) {
          await startReal(gen);
        } else {
          throw new Error('On-device voice is unavailable in this browser.');
        }
      } catch (error) {
        if (gen === generation && !disposed) {
          cleanupAudio();
          if (testMode) {
            state.mode = 'typed';
            state.listening = true;
            state.error = '';
          } else {
            state.mode = 'none';
            state.listening = false;
            state.error = error instanceof Error ? error.message : 'Voice entry could not start.';
          }
        }
      } finally {
        if (gen === generation) {
          state.starting = false;
          startingPromise = null;
          notify();
        }
      }
    })();
    return startingPromise;
  }

  async function stop(): Promise<void> {
    generation += 1;
    startingPromise = null;
    state.listening = false;
    state.starting = false;
    state.mode = 'none';
    state.error = '';
    cleanupAudio();
    notify();
  }

  function injectWords(words: string): boolean {
    return handleWords(words);
  }

  function dispose(): void {
    disposed = true;
    void stop();
  }

  return {
    supported,
    testMode,
    get listening() { return state.listening; },
    get state() { return { ...state }; },
    start,
    stop,
    injectWords,
    dispose,
  };
}

/**
 * React hook over `createVoiceEntryController`. Handlers are read through a
 * ref, so changing `getNegativeOn` or the callbacks never restarts listening.
 * The controller is disposed on unmount.
 */
export function useVoiceEntry(
  handlers: VoiceEntryHandlers,
  options: VoiceEntryOptions = {},
): UseVoiceEntryResult {
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;
  const [listening, setListening] = useState(false);
  const [error, setError] = useState('');
  const controllerRef = useRef<VoiceEntryController | null>(null);
  // React StrictMode mounts, unmounts, and remounts effects in dev. The
  // cleanup below disposes the controller; without recreating it here the
  // remounted hook would keep calling start() on a disposed controller
  // (start() no-ops), so voice could never start in dev/e2e.
  const disposedRef = useRef(false);
  if (!controllerRef.current || disposedRef.current) {
    controllerRef.current = createVoiceEntryController(
      {
        onNumber: (value, transcript) => handlersRef.current.onNumber(value, transcript),
        onReject: (transcript) => handlersRef.current.onReject(transcript),
        getNegativeOn: () => handlersRef.current.getNegativeOn(),
      },
      {
        testMode: options.testMode ?? defaultTestMode(),
        supported: options.supported,
        onStateChange: (next) => {
          setListening(next.listening);
          setError(next.error);
        },
      },
    );
  }
  const controller = controllerRef.current;

  useEffect(() => {
    disposedRef.current = false;
    return () => {
      disposedRef.current = true;
      controller.dispose();
    };
  }, [controller]);

  const start = useCallback((startOptions?: VoiceStartOptions) => controller.start(startOptions), [controller]);
  const stop = useCallback(() => controller.stop(), [controller]);
  const injectWords = useCallback((words: string) => controller.injectWords(words), [controller]);

  return { supported: controller.supported, testMode: controller.testMode, listening, error, start, stop, injectWords };
}
