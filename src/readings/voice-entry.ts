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

/**
 * Where a real (Vosk) start currently is. The tap asks for the
 * microphone first (`microphone`), then downloads the voice script
 * (~6 MB) and model (~41 MB) and starts the engine in a worker; that
 * used to happen silently after the tap, so the recorder looked frozen
 * and no mic prompt appeared until the very end. Remaining phases:
 * `script` (runtime download), `downloading-model` (model download,
 * with byte progress), `loading-model` (worker untar/engine start).
 * `idle` whenever not starting.
 */
export type VoiceLoadPhase = 'idle' | 'script' | 'downloading-model' | 'loading-model' | 'microphone';

export interface VoiceLoadProgress {
  receivedBytes: number;
  /** Content-Length of the model response, or null when the server sent none. */
  totalBytes: number | null;
}

export interface VoiceEntryState {
  listening: boolean;
  starting: boolean;
  supported: boolean;
  testMode: boolean;
  mode: 'none' | 'vosk' | 'typed';
  error: string;
  loadPhase: VoiceLoadPhase;
  loadProgress: VoiceLoadProgress | null;
}

export interface VoiceModelLoadEvents {
  phase: (phase: VoiceLoadPhase) => void;
  progress: (progress: VoiceLoadProgress) => void;
}

/** Loads the shared Vosk model (script + download + engine). Injectable in tests. */
export type VoiceModelLoader = (events: VoiceModelLoadEvents) => Promise<VoskModelLike>;

export interface VoiceEntryOptions {
  /** Allow typed-word injection as the listening source when no mic runs. */
  testMode?: boolean;
  /** Override mic support detection (tests). */
  supported?: boolean;
  /** Override the model loader (tests). The result is cached per loader and shared across starts. */
  loadModel?: VoiceModelLoader;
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
  /** True while a real start is loading (script/model/engine/mic not yet ready). */
  starting: boolean;
  loadPhase: VoiceLoadPhase;
  loadProgress: VoiceLoadProgress | null;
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
export interface VoskModelLike {
  ready: boolean;
  KaldiRecognizer: new (sampleRate: number, grammar?: string) => VoskRecognizerLike;
  on?: (event: string, listener: (message: { result?: boolean; error?: string }) => void) => void;
}
export interface VoskGlobalLike {
  createModel: (url: string) => Promise<VoskModelLike>;
  Model?: new (url: string) => VoskModelLike;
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

/** Minimal structural shape of the model download response (real fetch satisfies it). */
export interface VoiceModelDownloadResponseLike {
  ok: boolean;
  status: number;
  headers: { get: (name: string) => string | null };
  body: {
    getReader: () => {
      read: () => Promise<{ done: boolean; value?: Uint8Array }>;
    };
  } | null;
  arrayBuffer: () => Promise<ArrayBuffer>;
}

export type VoiceModelFetchLike = (url: string) => Promise<VoiceModelDownloadResponseLike>;

/**
 * Download the model archive ourselves (instead of letting the Vosk
 * worker fetch it) so the Start tap can show real progress. Reports are
 * throttled to 256 KB steps plus the final report. A missing
 * Content-Length yields a null total; a body-less response falls back to
 * a single arrayBuffer read.
 */
export async function downloadVoiceModelBlob(
  url: string,
  report: (progress: VoiceLoadProgress) => void,
  fetchImpl: VoiceModelFetchLike = (requestUrl) => fetch(requestUrl) as unknown as Promise<VoiceModelDownloadResponseLike>,
): Promise<Blob> {
  const response = await fetchImpl(url);
  if (!response.ok) throw new Error(`Voice model download failed (${response.status}).`);
  const headerTotal = Number(response.headers.get('content-length'));
  const totalBytes = Number.isFinite(headerTotal) && headerTotal > 0 ? headerTotal : null;
  if (!response.body) {
    const buffer = await response.arrayBuffer();
    report({ receivedBytes: buffer.byteLength, totalBytes: buffer.byteLength });
    return new Blob([buffer]);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let receivedBytes = 0;
  let lastReported = -1;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value && value.length > 0) {
      chunks.push(value);
      receivedBytes += value.length;
      if (receivedBytes - lastReported >= 256 * 1024) {
        lastReported = receivedBytes;
        report({ receivedBytes, totalBytes });
      }
    }
  }
  report({ receivedBytes, totalBytes });
  return new Blob(chunks as BlobPart[]);
}

/** Upper bound for one engine-load attempt (worker download + extract). */
export const VOSK_MODEL_LOAD_TIMEOUT_MS = 60_000;

function withLoadTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = globalThis.setTimeout(() => {
      reject(new Error('On-device voice model took too long to load.'));
    }, timeoutMs);
    promise.then(
      (value) => { globalThis.clearTimeout(timer); resolve(value); },
      (error: unknown) => { globalThis.clearTimeout(timer); reject(error); },
    );
  });
}

/**
 * Start one engine load. `createModel` in vosk-browser only settles on
 * the worker "load" event: a worker-side failure (fetch refused,
 * filesystem quota, extract error) posts "error" and the promise never
 * settles, which stranded the recorder on "Preparing voice engine…"
 * forever. Prefer the Model class so errors reject properly, and race
 * a timeout either way; the caller falls back from blob URL to the
 * direct model URL when an attempt fails.
 */
export async function createVoskModel(
  Vosk: VoskGlobalLike,
  url: string,
  timeoutMs: number = VOSK_MODEL_LOAD_TIMEOUT_MS,
): Promise<VoskModelLike> {
  const ModelCtor = Vosk.Model;
  if (typeof ModelCtor === 'function') {
    const model = new ModelCtor(url);
    if (typeof model.on === 'function') {
      // Call as a method (model.on), never detached: the real Model's
      // on() relies on its receiver.
      await withLoadTimeout(new Promise<void>((resolve, reject) => {
        model.on?.('load', (message) => {
          if (message.result) resolve();
          else reject(new Error('On-device voice model did not load.'));
        });
        model.on?.('error', (message) => {
          reject(new Error(message.error || 'On-device voice model did not load.'));
        });
      }), timeoutMs);
      if (!model.ready) throw new Error('On-device voice model did not load.');
      return model;
    }
  }
  const model = await withLoadTimeout(Vosk.createModel(url), timeoutMs);
  if (!model.ready) throw new Error('On-device voice model did not load.');
  return model;
}

/**
 * Default model loader: script, then a progress-reporting model
 * download, then engine start from a blob URL (the worker fetch becomes
 * a local read). Falls back to the direct model URL when the blob load
 * fails or stalls. The blob URL is revoked once the attempt settles:
 * the worker finishes downloading before it reports load, so nothing
 * fetches it lazily afterwards.
 */
async function loadDefaultVoiceModel(events: VoiceModelLoadEvents): Promise<VoskModelLike> {
  events.phase('script');
  const Vosk = await loadVoskScript();
  events.phase('downloading-model');
  const blob = await downloadVoiceModelBlob(VOSK_MODEL_URL, (progress) => events.progress(progress));
  events.phase('loading-model');
  if (typeof URL.createObjectURL !== 'function') {
    return createVoskModel(Vosk, VOSK_MODEL_URL);
  }
  const blobUrl = URL.createObjectURL(blob);
  try {
    const model = await createVoskModel(Vosk, blobUrl);
    URL.revokeObjectURL(blobUrl);
    return model;
  } catch {
    URL.revokeObjectURL(blobUrl);
    return createVoskModel(Vosk, VOSK_MODEL_URL);
  }
}

// One shared model per loader: the proof page loads the model once and
// reuses it across Start/Stop, and the recorder now does the same
// instead of re-downloading ~41 MB on every tap. A failed load clears
// the cache so the next tap retries. Concurrent starters share the
// in-flight promise (progress goes to the starter that began it).
let sharedModelPromise: Promise<VoskModelLike> | null = null;
let sharedModelLoader: VoiceModelLoader | null = null;

function loadVoiceModelShared(loader: VoiceModelLoader, events: VoiceModelLoadEvents): Promise<VoskModelLike> {
  if (sharedModelPromise && sharedModelLoader === loader) return sharedModelPromise;
  sharedModelLoader = loader;
  const promise = loader(events);
  sharedModelPromise = promise;
  promise.catch(() => {
    if (sharedModelPromise === promise) {
      sharedModelPromise = null;
      sharedModelLoader = null;
    }
  });
  return promise;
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

/** Results this soon after recognizer creation are stream-start transients, not speech. */
export const VOICE_WARM_UP_MS = 1000;

/**
 * Below this RMS level a 4096-sample buffer is treated as room noise:
 * the recognizer is fed silence instead, so endpointing still works
 * but fan/cooler hum cannot hallucinate number words (with a
 * numbers-only grammar, onset pops and noise tend to decode as a
 * leading "one" plus a digit, e.g. −1.5 for "one five").
 */
export const VOICE_ENERGY_THRESHOLD = 0.008;

export function audioRms(channelData: Float32Array): number {
  if (channelData.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < channelData.length; i += 1) {
    const sample = channelData[i];
    sum += sample * sample;
  }
  return Math.sqrt(sum / channelData.length);
}

export function isVoiceWarmUp(startedAtMs: number, nowMs: number): boolean {
  return nowMs - startedAtMs < VOICE_WARM_UP_MS;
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
    loadPhase: 'idle', loadProgress: null,
  };
  let disposed = false;
  let generation = 0;
  let startingPromise: Promise<void> | null = null;
  let context: AudioContext | undefined;
  let stream: MediaStream | undefined;
  let source: MediaStreamAudioSourceNode | undefined;
  let node: ScriptProcessorNode | undefined;
  let gainNode: GainNode | undefined;
  let silentBuffer: AudioBuffer | undefined;
  let recognizer: VoskRecognizerLike | undefined;
  let recognizerStartedAtMs = 0;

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
    try { gainNode?.disconnect(); } catch { /* already disconnected */ }
    try { source?.disconnect(); } catch { /* already disconnected */ }
    stream?.getTracks().forEach((track) => track.stop());
    const closing = recognizer;
    if (closing) {
      try { closing.retrieveFinalResult(); } catch { /* recognizer already gone */ }
      globalThis.setTimeout(() => { try { closing.remove(); } catch { /* already removed */ } }, 1000);
    }
    node = gainNode = source = stream = recognizer = undefined;
    silentBuffer = undefined;
    if (context && context.state !== 'closed') void context.close().catch(() => undefined);
    context = undefined;
  }

  async function startReal(gen: number): Promise<void> {
    const reportPhase = (phase: VoiceLoadPhase) => {
      if (gen === generation && !disposed) { state.loadPhase = phase; notify(); }
    };
    const reportProgress = (progress: VoiceLoadProgress) => {
      if (gen === generation && !disposed) { state.loadProgress = progress; notify(); }
    };
    const requestMicrophone = () => globalThis.navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    });
    const AudioCtor = (globalThis as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext })
      .AudioContext ?? (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtor || !globalThis.navigator.mediaDevices?.getUserMedia) {
      throw new Error('On-device voice is unavailable in this browser.');
    }
    // Microphone first, while the Start tap is still fresh: the prompt
    // appears immediately (previously it came after the model download,
    // so a slow or stuck load looked like nothing was happening), a
    // denial fails fast without downloading ~41 MB, and the context is
    // created inside the gesture instead of after the download, when
    // autoplay policy may leave it suspended. The permission stream is
    // released straight away so the mic is not left hot during the
    // download; permission persists, so the second request below does
    // not prompt again.
    const audioContext = new AudioCtor();
    context = audioContext;
    try { await audioContext.resume(); } catch { /* the state check below reports it */ }
    if (gen !== generation || disposed) { cleanupAudio(); return; }
    if (audioContext.state === 'suspended') {
      throw new Error('Microphone audio could not start in this browser.');
    }
    reportPhase('microphone');
    const permissionStream = await requestMicrophone();
    permissionStream.getTracks().forEach((track) => {
      try { track.stop(); } catch { /* track already ended */ }
    });
    if (gen !== generation || disposed) { cleanupAudio(); return; }
    // Cached model (repeat taps): the loader never runs, so name the
    // brief wait ourselves. A fresh load overwrites this immediately.
    reportPhase('loading-model');
    const model = await loadVoiceModelShared(options.loadModel ?? loadDefaultVoiceModel, {
      phase: reportPhase,
      progress: reportProgress,
    });
    if (gen !== generation || disposed) { cleanupAudio(); return; }
    if (!model.ready) throw new Error('On-device voice model did not load.');
    const grammar = JSON.stringify(VOICE_GRAMMAR_WORDS);
    const mediaStream = await requestMicrophone();
    stream = mediaStream;
    if (gen !== generation || disposed) { cleanupAudio(); return; }
    const rec = new model.KaldiRecognizer(audioContext.sampleRate, grammar);
    recognizer = rec;
    recognizerStartedAtMs = Date.now();
    rec.on('result', (message) => {
      // Stream-start transients (device pop, first buffers) often decode
      // as a phantom leading "one"; drop results from the warm-up window.
      if (isVoiceWarmUp(recognizerStartedAtMs, Date.now())) return;
      const text = message.result?.text?.trim();
      if (text) handleWords(text);
    });
    const mediaSource = audioContext.createMediaStreamSource(mediaStream);
    source = mediaSource;
    const processor = audioContext.createScriptProcessor(4096, 1, 1);
    node = processor;
    processor.onaudioprocess = (event) => {
      if (gen !== generation) return;
      const input = event.inputBuffer;
      if (audioRms(input.getChannelData(0)) < VOICE_ENERGY_THRESHOLD) {
        // Room noise only: feed silence so endpointing still tracks
        // pauses, but hum/clatter cannot hallucinate number words.
        if (!silentBuffer || silentBuffer.length !== input.length || silentBuffer.sampleRate !== input.sampleRate) {
          silentBuffer = audioContext.createBuffer(1, input.length, input.sampleRate);
        }
        rec.acceptWaveform(silentBuffer);
      } else {
        rec.acceptWaveform(input);
      }
    };
    mediaSource.connect(processor);
    // Zero-gain output keeps the processor running without playing the
    // microphone back through the speakers (feedback into the mic).
    const gain = audioContext.createGain();
    gain.gain.value = 0;
    gainNode = gain;
    processor.connect(gain);
    gain.connect(audioContext.destination);
    if (gen !== generation || disposed) { cleanupAudio(); return; }
    state.mode = 'vosk';
    state.listening = true;
    state.error = '';
    state.loadPhase = 'idle';
    state.loadProgress = null;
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
          state.loadPhase = 'idle';
          state.loadProgress = null;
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
          state.loadPhase = 'idle';
          state.loadProgress = null;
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
    state.loadPhase = 'idle';
    state.loadProgress = null;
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
  const [starting, setStarting] = useState(false);
  const [loadPhase, setLoadPhase] = useState<VoiceLoadPhase>('idle');
  const [loadProgress, setLoadProgress] = useState<VoiceLoadProgress | null>(null);
  const [error, setError] = useState('');
  const controllerRef = useRef<VoiceEntryController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createVoiceEntryController(
      {
        onNumber: (value, transcript) => handlersRef.current.onNumber(value, transcript),
        onReject: (transcript) => handlersRef.current.onReject(transcript),
        getNegativeOn: () => handlersRef.current.getNegativeOn(),
      },
      {
        testMode: options.testMode ?? defaultTestMode(),
        supported: options.supported,
        loadModel: options.loadModel,
        onStateChange: (next) => {
          setListening(next.listening);
          setStarting(next.starting);
          setLoadPhase(next.loadPhase);
          setLoadProgress(next.loadProgress);
          setError(next.error);
        },
      },
    );
  }
  const controller = controllerRef.current;

  // Cleanup stops listening but must NOT dispose: React StrictMode
  // simulates unmount/remount by re-running effects without a re-render,
  // so a disposed ref-held controller would stay dead and start() would
  // no-op forever in dev/e2e. stop() releases the mic/recognizer; the
  // controller itself is garbage-collected with the component on a real
  // unmount.
  useEffect(() => () => { void controller.stop(); }, [controller]);

  const start = useCallback((startOptions?: VoiceStartOptions) => controller.start(startOptions), [controller]);
  const stop = useCallback(() => controller.stop(), [controller]);
  const injectWords = useCallback((words: string) => controller.injectWords(words), [controller]);

  return { supported: controller.supported, testMode: controller.testMode, listening, starting, loadPhase, loadProgress, error, start, stop, injectWords };
}
