import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  isValidUsPhoneNumber,
  nationalPhoneDigits,
  toE164PhoneNumber,
  usPhoneValidationError,
} from './phone-number.js';

test('nationalPhoneDigits keeps digits only and folds a pasted country code', () => {
  assert.equal(nationalPhoneDigits('4155550123'), '4155550123');
  assert.equal(nationalPhoneDigits('(415) 555-0123'), '4155550123');
  assert.equal(nationalPhoneDigits('+14155550123'), '4155550123');
  assert.equal(nationalPhoneDigits('14155550123'), '4155550123');
  assert.equal(nationalPhoneDigits('+1 (415) 555-0123'), '4155550123');
  assert.equal(nationalPhoneDigits('415-555-0123 x9'), '41555501239');
  assert.equal(nationalPhoneDigits('call me'), '');
  assert.equal(nationalPhoneDigits(''), '');
  // Digit runs that are not a US country code plus 10 digits are kept
  // whole so validation can reject them instead of guessing.
  assert.equal(nationalPhoneDigits('44207123456'), '44207123456');
});

test('toE164PhoneNumber prepends +1 and is idempotent for E.164 input', () => {
  assert.equal(toE164PhoneNumber('4155550123'), '+14155550123');
  assert.equal(toE164PhoneNumber('+14155550123'), '+14155550123');
  assert.equal(toE164PhoneNumber('14155550123'), '+14155550123');
  assert.equal(toE164PhoneNumber('(415) 555-0123'), '+14155550123');
  assert.match(toE164PhoneNumber('4155550123') ?? '', /^\+[1-9]\d{7,14}$/);
});

test('validation rejects short, long, and impossible US numbers', () => {
  assert.equal(usPhoneValidationError('4155550123'), null);
  assert.equal(usPhoneValidationError('+14155550123'), null);
  assert.equal(isValidUsPhoneNumber('4155550123'), true);

  // The reported gap: a bare 7-digit number with no area code.
  assert.equal(usPhoneValidationError('5550123'), 'Enter a 10-digit US phone number.');
  assert.equal(usPhoneValidationError(''), 'Enter a 10-digit US phone number.');
  assert.equal(usPhoneValidationError('41555501234'), 'Enter a 10-digit US phone number.');
  assert.equal(usPhoneValidationError('44207123456'), 'Enter a 10-digit US phone number.');

  assert.equal(usPhoneValidationError('1155550123'), 'Enter a valid US phone number.');
  assert.equal(usPhoneValidationError('4150550123'), 'Enter a valid US phone number.');
  assert.equal(usPhoneValidationError('0155550123'), 'Enter a valid US phone number.');

  assert.equal(toE164PhoneNumber('5550123'), null);
  assert.equal(toE164PhoneNumber('1155550123'), null);
  assert.equal(isValidUsPhoneNumber('5550123'), false);
});
