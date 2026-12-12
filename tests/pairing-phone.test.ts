import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizePairingPhone } from '../src/whatsapp/phone.js';

test('normalizePairingPhone accepts E.164 with formatting and strips the + prefix', () => {
  assert.equal(normalizePairingPhone('+55 81 99999-9999'), '5581999999999');
  assert.equal(normalizePairingPhone('+1 (555) 123-4567'), '15551234567');
  assert.equal(normalizePairingPhone('5581999999999'), '5581999999999');
  assert.equal(normalizePairingPhone('  55 81 9.9999-9999  '), '5581999999999');
});

test('normalizePairingPhone strips the 00 international trunk prefix', () => {
  // Regression: "0055..." used to reach Baileys verbatim and produce an invalid JID.
  assert.equal(normalizePairingPhone('0055 81 99999-9999'), '5581999999999');
  assert.equal(normalizePairingPhone('0015551234567'), '15551234567');
});

test('normalizePairingPhone rejects empty, malformed, too short, too long and leading-zero input', () => {
  for (const value of ['', '   ', 'abc', '+55 (81', '12345', '1234567890123456', '05581999999999', '55+8199999999']) {
    assert.throws(() => normalizePairingPhone(value), /inválido/, `expected ${JSON.stringify(value)} to be rejected`);
  }
});

test('normalizePairingPhone rejects non-string input without throwing a TypeError', () => {
  for (const value of [null, undefined, 5581999999999, {}, []]) {
    assert.throws(() => normalizePairingPhone(value as unknown as string), /inválido/);
  }
});

test('normalizePairingPhone enforces the 8..15 digit boundary', () => {
  assert.equal(normalizePairingPhone('12345678'), '12345678');
  assert.equal(normalizePairingPhone('123456789012345'), '123456789012345');
  assert.throws(() => normalizePairingPhone('1234567'), /inválido/);
  assert.throws(() => normalizePairingPhone('1234567890123456'), /inválido/);
});
