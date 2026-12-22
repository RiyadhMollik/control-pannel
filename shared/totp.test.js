'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { base32Encode, base32Decode, code, verify, generateSecret } = require('./totp');

const RFC_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

test('base32Encode/Decode follows RFC 4648 vectors', () => {
  const vectors = [
    ['', ''],
    ['f', 'MY'],
    ['fo', 'MZXQ'],
    ['foo', 'MZXW6'],
    ['foob', 'MZXW6YQ'],
    ['fooba', 'MZXW6YTB'],
    ['foobar', 'MZXW6YTBOI'],
  ];

  for (const [input, encoded] of vectors) {
    assert.equal(base32Encode(Buffer.from(input, 'ascii')), encoded);
    assert.equal(base32Decode(encoded).toString('ascii'), input);
  }
});

test('base32 round trips byte strings of every padding length', () => {
  const inputs = [
    Buffer.alloc(0),
    Buffer.from([0]),
    Buffer.from([1, 2]),
    Buffer.from([255]),
    Buffer.from([0, 255]),
    Buffer.from('hello world'),
    Buffer.from(Array.from({ length: 100 }, (_, i) => i)),
  ];

  for (const buf of inputs) {
    assert.deepEqual(base32Decode(base32Encode(buf)), buf, `round trip length ${buf.length}`);
  }
});

test('base32Decode ignores whitespace and padding', () => {
  const raw = base32Encode(Buffer.from('12345678901234567890', 'ascii'));
  const encoded = `${raw.match(/.{1,4}/g).join(' ').toLowerCase()}=`;

  assert.equal(base32Decode(encoded).toString('ascii'), '12345678901234567890');
});

test('code matches RFC 6238 SHA-1 vectors (6-digit truncation)', () => {
  // RFC 6238 Table 1, SHA-1, 30-second steps. The table publishes 8-digit
  // codes; code() returns the 6-digit truncation, which is the last six digits.
  const vectors = [
    [1, '94287082'],
    [37037036, '07081804'],
    [37037037, '14050471'],
    [41152263, '89005924'],
    [66666666, '69279037'],
    [666666666, '65353130'],
  ];

  for (const [counter, rfc8] of vectors) {
    assert.equal(code(RFC_SECRET, counter), rfc8.slice(-6), `counter ${counter}`);
  }
});

test('verify accepts the current code and the neighbouring steps', () => {
  const now = 1111111111000;
  const step = Math.floor(now / 30000);

  assert.equal(verify(RFC_SECRET, code(RFC_SECRET, step), now), true);
  assert.equal(verify(RFC_SECRET, code(RFC_SECRET, step - 1), now), true);
  assert.equal(verify(RFC_SECRET, code(RFC_SECRET, step + 1), now), true);
});

test('verify rejects a wrong code and malformed tokens', () => {
  const now = 1111111111000;
  const step = Math.floor(now / 30000);
  const current = code(RFC_SECRET, step);
  const wrong = current[0] === '0' ? `1${current.slice(1)}` : `0${current.slice(1)}`;

  assert.equal(verify(RFC_SECRET, wrong, now), false);
  assert.equal(verify(RFC_SECRET, '12345', now), false);
  assert.equal(verify(RFC_SECRET, '1234567', now), false);
  assert.equal(verify(RFC_SECRET, '', now), false);
});

test('generateSecret returns a 20-byte base32 secret', () => {
  const secret = generateSecret();

  assert.match(secret, /^[A-Z2-7]{32}$/);
  assert.equal(base32Decode(secret).length, 20);
});