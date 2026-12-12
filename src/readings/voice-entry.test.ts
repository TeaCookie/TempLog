import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyVoiceNumber,
  classifyVoiceWords,
  createVoiceEntryController,
  playRejectSound,
  type RejectAudioContextLike,
  type VoiceEntryHandlers,
} from './voice-entry.ts';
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
