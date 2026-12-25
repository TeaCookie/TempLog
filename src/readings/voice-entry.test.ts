import assert from 'node:assert/strict';
import test from 'node:test';
import {
  VOICE_ENERGY_THRESHOLD,
  VOICE_GRAMMAR_WORDS,
  applyVoiceNumber,
  audioRms,
  isVoiceWarmUp,
  classifyVoiceWords,
  createVoskModel,
  createVoiceEntryController,
  downloadVoiceModelBlob,
  playRejectSound,
  type RejectAudioContextLike,
  type VoiceEntryHandlers,
  type VoiceEntryState,
  type VoiceLoadProgress,
  type VoiceModelLoader,
  type VoskGlobalLike,
} from './voice-entry.ts';
import { parseReading } from '../number-parser.ts';
import { parseManualReading } from './reading-cells.ts';
import type { LocalCells } from './local-session-store.ts';

function emptyCells(rows = 50): LocalCells {
  return Array.from({ length: rows }, () => ({}));
}

test('classifyVoiceWords applies the negative toggle and spoken sign overrides', () => {
  assert.deepEqual(classifyVoiceWords('sixteen four', true), { kind: 'number', value: -16.4, transcript: 'sixteen four' });
  assert.deepEqual(classifyVoiceWords('sixteen four', false), { kind: 'number', value: 16.4, transcript: 'sixteen four' });
  assert.deepEqual(classifyVoiceWords('positive four', true), { kind: 'number', value: 4, transcript: 'positive four' });
  assert.deepEqual(classifyVoiceWords('sixteen point four', true), { kind: 'number', value: -16.4, transcript: 'sixteen point four' });
});

test('classifyVoiceWords rejects non-empty unknown speech and ignores silence', () => {
  assert.deepEqual(classifyVoiceWords('banana split', true), { kind: 'reject', transcript: 'banana split' });
  assert.deepEqual(classifyVoiceWords('[unk]', true), { kind: 'reject', transcript: '[unk]' });
  assert.deepEqual(classifyVoiceWords('four degrees', true), { kind: 'reject', transcript: 'four degrees' });
  assert.deepEqual(classifyVoiceWords('', true), { kind: 'ignore' });
  assert.deepEqual(classifyVoiceWords('   ', true), { kind: 'ignore' });
});

test('voice save advances temp to product to next row', () => {
  const at = '2026-01-01T00:00:00.000Z';
  const first = applyVoiceNumber({ cells: emptyCells(), focused: { row: 0, field: 'temp' }, value: -16.4, skipProduct: false, recordedAt: at });
  assert.equal(first.cells[0].temp?.state, 'value');
  assert.deepEqual(first.nextFocus, { row: 0, field: 'product' });

  const second = applyVoiceNumber({ cells: first.cells, focused: first.nextFocus, value: -5, skipProduct: false, recordedAt: at });
  assert.equal(second.cells[0].product?.state, 'value');
  assert.deepEqual(second.nextFocus, { row: 1, field: 'temp' });
  assert.match(second.status, /Next cell selected/);
});

test('voice save with skip-product marks product empty and jumps to next row temp', () => {
  const at = '2026-01-01T00:00:00.000Z';
  const result = applyVoiceNumber({ cells: emptyCells(), focused: { row: 0, field: 'temp' }, value: -16.4, skipProduct: true, recordedAt: at });
  assert.equal(result.cells[0].temp?.state, 'value');
  assert.equal(result.cells[0].product?.state, 'empty');
  assert.deepEqual(result.nextFocus, { row: 1, field: 'temp' });
  assert.match(result.status, /product marked empty\. Next row selected/);
});

test('voice save on the last cell stays put and reports completion', () => {
  const at = '2026-01-01T00:00:00.000Z';
  const normal = applyVoiceNumber({ cells: emptyCells(2), focused: { row: 1, field: 'product' }, value: 4, skipProduct: false, recordedAt: at });
  assert.deepEqual(normal.nextFocus, { row: 1, field: 'product' });
  assert.match(normal.status, /All 50 rows are complete/);

  const skipped = applyVoiceNumber({ cells: emptyCells(2), focused: { row: 1, field: 'temp' }, value: 4, skipProduct: true, recordedAt: at });
  assert.equal(skipped.cells[1].product?.state, 'empty');
  assert.deepEqual(skipped.nextFocus, { row: 1, field: 'product' });
  assert.match(skipped.status, /All 50 rows are complete/);
});

test('voice save appends to cell history', () => {
  const at = '2026-01-01T00:00:00.000Z';
  const first = applyVoiceNumber({ cells: emptyCells(), focused: { row: 2, field: 'temp' }, value: -1.5, skipProduct: false, recordedAt: at });
  const second = applyVoiceNumber({ cells: first.cells, focused: { row: 2, field: 'temp' }, value: -2.5, skipProduct: false, recordedAt: at });
  const cell = second.cells[2].temp;
  assert.equal(cell?.state, 'value');
  assert.equal(cell?.history.length, 2);
});

test('controller in typed test mode dispatches numbers, rejects unknown speech, and stops', async () => {
  const numbers: Array<[number, string]> = [];
  const rejects: string[] = [];
  let negativeOn = true;
  const handlers: VoiceEntryHandlers = {
    onNumber: (value, transcript) => { numbers.push([value, transcript]); },
    onReject: (transcript) => { rejects.push(transcript); },
    getNegativeOn: () => negativeOn,
  };
  const controller = createVoiceEntryController(handlers, { testMode: true, supported: false });

  // Typed injection only acts while listening.
  assert.equal(controller.injectWords('sixteen four'), false);
  assert.deepEqual(numbers, []);

  await controller.start();
  assert.equal(controller.listening, true);
  assert.equal(controller.state.mode, 'typed');

  assert.equal(controller.injectWords('sixteen four'), true);
  assert.equal(controller.injectWords('banana split'), true);
  assert.equal(controller.injectWords(''), false);
  negativeOn = false;
  assert.equal(controller.injectWords('positive four'), true);
  assert.equal(controller.injectWords('four'), true);

  assert.deepEqual(numbers, [[-16.4, 'sixteen four'], [4, 'positive four'], [4, 'four']]);
  assert.deepEqual(rejects, ['banana split']);

  await controller.stop();
  assert.equal(controller.listening, false);
  assert.equal(controller.injectWords('four'), false);
  assert.equal(numbers.length, 3);
  controller.dispose();
});

test('typedTestMode start listens for typed words without a recognizer', async () => {
  const numbers: number[] = [];
  const controller = createVoiceEntryController(
    { onNumber: (value) => { numbers.push(value); }, onReject: () => undefined, getNegativeOn: () => true },
    { testMode: true, supported: true },
  );
  await controller.start({ typedTestMode: true });
  assert.equal(controller.listening, true);
  assert.equal(controller.state.mode, 'typed');
  assert.equal(controller.injectWords('four'), true);
  assert.deepEqual(numbers, [-4]);
  await controller.stop();
  controller.dispose();
});

test('controller without mic support and without test mode cannot start listening', async () => {
  const controller = createVoiceEntryController(
    { onNumber: () => undefined, onReject: () => undefined, getNegativeOn: () => true },
    { testMode: false, supported: false },
  );
  assert.equal(controller.supported, false);
  await controller.start();
  assert.equal(controller.listening, false);
  assert.match(controller.state.error, /unavailable/);
  controller.dispose();
});

test('recorder grammar pins the exact number-only word list without forty/fifty/sixty (#166)', () => {
  assert.deepEqual([...VOICE_GRAMMAR_WORDS], [
    'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine',
    'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen',
    'seventeen', 'eighteen', 'nineteen', 'twenty', 'thirty',
    'point', 'negative', 'positive', '[unk]',
  ]);
  for (const excluded of ['forty', 'fifty', 'sixty']) {
    assert.ok(!VOICE_GRAMMAR_WORDS.includes(excluded as never), excluded);
  }
});

test('classifyVoiceWords loud-rejects forty/fifty/sixty utterances instead of recording them (#166)', () => {
  for (const spoken of [
    'forty',
    'forty one',
    'forty one five',
    'forty point five',
    'fifty two',
    'fifty point five',
    'sixty',
    'sixty nine point nine',
    'negative forty one',
    'positive fifty two',
    'Forty One',
  ]) {
    assert.deepEqual(
      classifyVoiceWords(spoken, true),
      { kind: 'reject', transcript: spoken },
      spoken,
    );
    assert.deepEqual(
      classifyVoiceWords(spoken, false),
      { kind: 'reject', transcript: spoken },
      spoken,
    );
  }
});

test('classifyVoiceWords still accepts twenty/thirty utterances by voice (#166)', () => {
  assert.deepEqual(classifyVoiceWords('twenty', true), { kind: 'number', value: -20, transcript: 'twenty' });
  assert.deepEqual(classifyVoiceWords('twenty one', true), { kind: 'number', value: -21, transcript: 'twenty one' });
  assert.deepEqual(classifyVoiceWords('twenty one five', true), { kind: 'number', value: -21.5, transcript: 'twenty one five' });
  assert.deepEqual(classifyVoiceWords('twenty point five', true), { kind: 'number', value: -20.5, transcript: 'twenty point five' });
  assert.deepEqual(classifyVoiceWords('thirty nine point nine', true), { kind: 'number', value: -39.9, transcript: 'thirty nine point nine' });
});

test('number parser and manual keypad entry still parse forty-something values (#166)', () => {
  // Voice-only restriction: the shared parser is unchanged.
  assert.equal(parseReading('forty one', true), -41);
  assert.equal(parseReading('forty point five', true), -40.5);
  assert.equal(parseReading('fifty two', false), 52);
  assert.equal(parseReading('sixty', true), -60);
  // Manual/keypad entry parses digit strings, independent of the grammar.
  assert.equal(parseManualReading('41', true), -41);
  assert.equal(parseManualReading('40.5', false), 40.5);
});

test('controller loud-rejects a forty decode and records twenty instead (#166)', async () => {
  const numbers: Array<[number, string]> = [];
  const rejects: string[] = [];
  const controller = createVoiceEntryController(
    {
      onNumber: (value, transcript) => { numbers.push([value, transcript]); },
      onReject: (transcript) => { rejects.push(transcript); },
      getNegativeOn: () => true,
    },
    { testMode: true, supported: false },
  );
  await controller.start();
  // A residual forty/fifty decode (or [unk]) reaches onReject — the
  // caller's sound + flash path — and is never recorded as a number.
  assert.equal(controller.injectWords('forty one'), true);
  assert.equal(controller.injectWords('fifty point five'), true);
  assert.equal(controller.injectWords('[unk]'), true);
  assert.deepEqual(numbers, []);
  assert.deepEqual(rejects, ['forty one', 'fifty point five', '[unk]']);

  assert.equal(controller.injectWords('twenty one'), true);
  assert.equal(controller.injectWords('twenty point five'), true);
  assert.deepEqual(numbers, [[-21, 'twenty one'], [-20.5, 'twenty point five']]);
  await controller.stop();
  controller.dispose();
});

function fakeDownloadResponse(chunks: Uint8Array[], total: number | null) {
  let index = 0;
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => (name.toLowerCase() === 'content-length' && total !== null ? String(total) : null),
    },
    body: {
      getReader: () => ({
        read: async () => (index < chunks.length
          ? { done: false as const, value: chunks[index++] }
          : { done: true as const, value: undefined }),
      }),
    },
    arrayBuffer: async () => {
      const joined = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
      let offset = 0;
      for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.length; }
      return joined.buffer;
    },
  };
}

test('downloadVoiceModelBlob reports monotonic progress and returns the full blob', async () => {
  const reports: VoiceLoadProgress[] = [];
  const blob = await downloadVoiceModelBlob(
    'https://example.test/model.tar.gz',
    (progress) => reports.push({ ...progress }),
    async () => fakeDownloadResponse([new Uint8Array(100), new Uint8Array(50)], 150),
  );
  assert.equal(blob.size, 150);
  assert.deepEqual(reports.at(-1), { receivedBytes: 150, totalBytes: 150 });
  assert.ok(reports.every((progress, i) => i === 0 || progress.receivedBytes >= reports[i - 1].receivedBytes));
});

test('downloadVoiceModelBlob tolerates a missing content-length and a body-less response', async () => {
  const streamedReports: VoiceLoadProgress[] = [];
  const streamed = await downloadVoiceModelBlob(
    'https://example.test/model.tar.gz',
    (progress) => streamedReports.push({ ...progress }),
    async () => fakeDownloadResponse([new Uint8Array(40)], null),
  );
  assert.equal(streamed.size, 40);
  assert.deepEqual(streamedReports.at(-1), { receivedBytes: 40, totalBytes: null });

  const fallbackReports: VoiceLoadProgress[] = [];
  const fallback = await downloadVoiceModelBlob(
    'https://example.test/model.tar.gz',
    (progress) => fallbackReports.push({ ...progress }),
    async () => ({ ...fakeDownloadResponse([new Uint8Array(10), new Uint8Array(5)], 15), body: null }),
  );
  assert.equal(fallback.size, 15);
  assert.deepEqual(fallbackReports.at(-1), { receivedBytes: 15, totalBytes: 15 });

  await assert.rejects(
    downloadVoiceModelBlob('https://example.test/model.tar.gz', () => undefined, async () => ({
      ...fakeDownloadResponse([], null), ok: false, status: 503,
    })),
    /503/,
  );
});

class FakeRecognizer {
  on(): void {}
  acceptWaveform(): void {}
  retrieveFinalResult(): void {}
  remove(): void {}
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  sampleRate = 16000;
  state = 'suspended';
  destination = {};
  currentTime = 0;
  resumed = false;
  constructor() { FakeAudioContext.instances.push(this); }
  async resume(): Promise<void> { this.resumed = true; this.state = 'running'; }
  createMediaStreamSource(): unknown { return { connect(): void {}, disconnect(): void {} }; }
  createScriptProcessor(): unknown { return { connect(): void {}, disconnect(): void {}, onaudioprocess: null }; }
  createGain(): unknown { return { gain: { value: 1 }, connect(): void {}, disconnect(): void {} }; }
  createBuffer(channels: number, length: number, sampleRate: number): unknown {
    return { numberOfChannels: channels, length, sampleRate, getChannelData: () => new Float32Array(length) };
  }
  async close(): Promise<void> { this.state = 'closed'; }
}

const audioCallOrder: string[] = [];

function installFakeAudio(): () => void {
  const globals = globalThis as unknown as Record<string, unknown>;
  const previousAudioContext = globals.AudioContext;
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  globals.AudioContext = FakeAudioContext;
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      mediaDevices: {
        getUserMedia: async () => {
          audioCallOrder.push('mic');
          return { getTracks: () => [] };
        },
      },
    },
    configurable: true,
  });
  return () => {
    if (previousAudioContext === undefined) delete globals.AudioContext;
    else globals.AudioContext = previousAudioContext;
    if (navigatorDescriptor) Object.defineProperty(globalThis, 'navigator', navigatorDescriptor);
    else delete (globalThis as unknown as Record<string, unknown>).navigator;
  };
}

test('controller reports starting phases and progress, resumes audio, and caches the model across starts', async () => {
  const restore = installFakeAudio();
  FakeAudioContext.instances = [];
  audioCallOrder.length = 0;
  try {
    let loadCalls = 0;
    let releaseGate = (): void => undefined;
    const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    const fakeModel = { ready: true, KaldiRecognizer: FakeRecognizer };
    const loadModel: VoiceModelLoader = async (events) => {
      loadCalls += 1;
      audioCallOrder.push('load');
      events.phase('script');
      events.phase('downloading-model');
      events.progress({ receivedBytes: 50, totalBytes: 100 });
      await gate;
      events.phase('loading-model');
      return fakeModel as never;
    };
    const seen: VoiceEntryState[] = [];
    const controller = createVoiceEntryController(
      { onNumber: () => undefined, onReject: () => undefined, getNegativeOn: () => true },
      { testMode: false, supported: true, loadModel, onStateChange: (state) => seen.push({ ...state }) },
    );

    const started = controller.start();
    assert.equal(controller.state.starting, true);
    assert.equal(controller.listening, false);
    // Microphone permission is requested before the model load starts.
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    assert.deepEqual(audioCallOrder.slice(0, 2), ['mic', 'load']);
    assert.equal(controller.state.loadPhase, 'downloading-model');
    assert.deepEqual(controller.state.loadProgress, { receivedBytes: 50, totalBytes: 100 });
    releaseGate();
    await started;

    assert.equal(controller.listening, true);
    assert.equal(controller.state.starting, false);
    assert.equal(controller.state.loadPhase, 'idle');
    assert.ok(seen.some((state) => state.starting && state.loadPhase === 'downloading-model'));
    assert.equal(FakeAudioContext.instances.length, 1);
    assert.equal(FakeAudioContext.instances[0].resumed, true);

    await controller.stop();
    await controller.start();
    assert.equal(loadCalls, 1);
    assert.equal(controller.listening, true);
    await controller.stop();
    controller.dispose();
  } finally {
    restore();
  }
});

test('stop during model load cancels the start instead of listening', async () => {
  const restore = installFakeAudio();
  try {
    let releaseGate = (): void => undefined;
    const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    const fakeModel = { ready: true, KaldiRecognizer: FakeRecognizer };
    const loadModel: VoiceModelLoader = async () => {
      await gate;
      return fakeModel as never;
    };
    const controller = createVoiceEntryController(
      { onNumber: () => undefined, onReject: () => undefined, getNegativeOn: () => true },
      { testMode: false, supported: true, loadModel },
    );
    const started = controller.start();
    assert.equal(controller.state.starting, true);
    await controller.stop();
    assert.equal(controller.state.starting, false);
    releaseGate();
    await started;
    assert.equal(controller.listening, false);
    controller.dispose();
  } finally {
    restore();
  }
});

test('audioRms and voice warm-up helpers gate noise and stream-start transients', () => {
  assert.equal(audioRms(new Float32Array(0)), 0);
  assert.equal(audioRms(new Float32Array([0, 0, 0, 0])), 0);
  assert.ok(audioRms(new Float32Array([0.001, -0.001, 0.001])) < VOICE_ENERGY_THRESHOLD);
  assert.ok(audioRms(new Float32Array([0.5, -0.5, 0.5, -0.5])) > VOICE_ENERGY_THRESHOLD);
  assert.equal(isVoiceWarmUp(1000, 1000), true);
  assert.equal(isVoiceWarmUp(1000, 1999), true);
  assert.equal(isVoiceWarmUp(1000, 2000), false);
});

class CapturingRecognizer {
  static last: CapturingRecognizer | undefined;
  listener: ((message: { result?: { text?: string } }) => void) | undefined;
  constructor() { CapturingRecognizer.last = this; }
  on(event: string, listener: (message: { result?: { text?: string } }) => void): void {
    if (event === 'result') this.listener = listener;
  }
  acceptWaveform(): void {}
  retrieveFinalResult(): void {}
  remove(): void {}
  emitResult(text: string): void {
    this.listener?.({ result: { text } });
  }
}

test('recognizer results during warm-up are dropped, later results save', async () => {
  const restore = installFakeAudio();
  const realNow = Date.now;
  try {
    const numbers: number[] = [];
    const controller = createVoiceEntryController(
      { onNumber: (value) => { numbers.push(value); }, onReject: () => undefined, getNegativeOn: () => true },
      {
        testMode: false,
        supported: true,
        loadModel: async () => ({ ready: true, KaldiRecognizer: CapturingRecognizer }) as never,
      },
    );
    await controller.start();
    assert.equal(controller.listening, true);
    const recognizer = CapturingRecognizer.last;
    assert.ok(recognizer);
    recognizer.emitResult('five');
    assert.deepEqual(numbers, []);
    Date.now = () => realNow() + 2000;
    recognizer.emitResult('five');
    assert.deepEqual(numbers, [-5]);
    await controller.stop();
    controller.dispose();
  } finally {
    Date.now = realNow;
    restore();
  }
});

type FakeModelListener = (message: { result?: boolean; error?: string }) => void;

class FakeEventModel {
  static urls: string[] = [];
  ready = false;
  KaldiRecognizer = FakeRecognizer;
  private listeners = new Map<string, FakeModelListener[]>();

  constructor(url: string) {
    FakeEventModel.urls.push(url);
    queueMicrotask(() => {
      if (url.includes('bad')) {
        this.emit('error', { error: 'worker exploded' });
      } else if (url.includes('never')) {
        // Neither load nor error: createModel would hang forever here.
      } else if (url.includes('false')) {
        this.emit('load', { result: false });
      } else {
        this.ready = true;
        this.emit('load', { result: true });
      }
    });
  }

  on(event: string, listener: FakeModelListener): void {
    const existing = this.listeners.get(event) ?? [];
    existing.push(listener);
    this.listeners.set(event, existing);
  }

  private emit(event: string, message: { result?: boolean; error?: string }): void {
    for (const listener of this.listeners.get(event) ?? []) listener(message);
  }
}

test('createVoskModel resolves via Model load events without createModel', async () => {
  FakeEventModel.urls = [];
  const Vosk: VoskGlobalLike = {
    Model: FakeEventModel,
    createModel: async () => { throw new Error('createModel must not be called'); },
  };
  const model = await createVoskModel(Vosk, 'https://example.test/model.tar.gz');
  assert.equal(model.ready, true);
  assert.deepEqual(FakeEventModel.urls, ['https://example.test/model.tar.gz']);
});

test('createVoskModel rejects on worker error and on load result false', async () => {
  const Vosk: VoskGlobalLike = {
    Model: FakeEventModel,
    createModel: async () => { throw new Error('createModel must not be called'); },
  };
  await assert.rejects(createVoskModel(Vosk, 'bad-url'), /worker exploded/);
  await assert.rejects(createVoskModel(Vosk, 'false-url'), /did not load/);
});

test('createVoskModel times out when the worker never answers', async () => {
  const Vosk: VoskGlobalLike = {
    Model: FakeEventModel,
    createModel: async () => { throw new Error('createModel must not be called'); },
  };
  await assert.rejects(createVoskModel(Vosk, 'never-url', 25), /took too long/);
});

test('createVoskModel falls back to createModel when Model is absent', async () => {
  const Vosk: VoskGlobalLike = {
    createModel: async (url) => {
      assert.equal(url, 'https://example.test/model.tar.gz');
      return { ready: true, KaldiRecognizer: FakeRecognizer };
    },
  };
  const model = await createVoskModel(Vosk, 'https://example.test/model.tar.gz');
  assert.equal(model.ready, true);
});

test('playRejectSound schedules two beeps on a fake audio context', () => {
  let oscillators = 0;
  let starts = 0;
  let stops = 0;
  const fake = (): RejectAudioContextLike => ({
    destination: {},
    currentTime: 10,
    state: 'running',
    createOscillator: () => {
      oscillators += 1;
      return {
        type: '',
        frequency: { value: 0 },
        connect: () => undefined,
        start: () => { starts += 1; },
        stop: () => { stops += 1; },
      };
    },
    createGain: () => ({
      gain: { value: 0, setValueAtTime: () => undefined, exponentialRampToValueAtTime: () => undefined },
      connect: () => undefined,
    }),
  });
  assert.equal(playRejectSound(fake), true);
  assert.equal(oscillators, 2);
  assert.equal(starts, 2);
  assert.equal(stops, 2);
  assert.equal(playRejectSound(() => null), false);
  assert.equal(playRejectSound(() => { throw new Error('no audio'); }), false);
});
