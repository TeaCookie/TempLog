import assert from 'node:assert/strict';
import test from 'node:test';
import { parseReading } from './number-parser.ts';

test('parses spoken temperature readings with the negative toggle on', () => {
  const cases: Array<[string, number | null]> = [
    ['sixteen four', -16.4],
    ['sixteen', -16],
    ['four', -4],
    ['twenty one', -21],
    ['twenty one five', -21.5],
    ['positive four', 4],
    // A whole tens+ones reading wins over the shorthand fraction reading.
    ['twenty five', -25],
    ['one five', -1.5],
    ['zero five', -0.5],
    ['nineteen nine', -19.9],
    ['twenty point five', -20.5],
  ];

  for (const [spoken, expected] of cases) {
    assert.equal(parseReading(spoken), expected, spoken);
  }
});

test('accepts explicit point and sign words', () => {
  const cases: Array<[string, number | null]> = [
    ['sixteen point four', -16.4],
    ['sixteen point zero', -16],
    ['negative four', -4],
    ['positive sixteen point five', 16.5],
    ['negative', null],
    ['positive', null],
    ['point', null],
  ];

  for (const [spoken, expected] of cases) {
    assert.equal(parseReading(spoken), expected, spoken);
  }
});

test('rejects incomplete, unknown, or malformed phrases', () => {
  const cases = [
    '',
    '   ',
    'sixteen point',
    'sixteen four five',
    'sixteen point four five',
    'twenty one two three',
    'negative positive four',
    'four degrees',
    'temperature sixteen',
    'constructor',
    'toString',
    '__proto__',
  ];

  for (const spoken of cases) {
    assert.equal(parseReading(spoken), null, spoken);
  }
});

test('the negative toggle applies unless a spoken sign overrides it', () => {
  assert.equal(parseReading('four', false), 4);
  assert.equal(parseReading('negative four', false), -4);
  assert.equal(parseReading('positive four', true), 4);
});
