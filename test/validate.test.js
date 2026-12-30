'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  ValidationError, str, int, bool, oneOf, arr, obj, optional, map, password, RE, validate, describe,
} = require('../shared/validate');

function rejects(schema, value, path, message, field = path) {
  const fullPath = field || 'value';
  assert.throws(() => validate(schema, value, path), (err) => {
    assert.ok(err instanceof ValidationError);
    assert.equal(err.message, `${fullPath}: ${message}`);
    assert.equal(err.field, field);
    assert.equal(err.status, 400);
    return true;
  });
}

test('str trims, normalizes, and enforces type, content, length, and format', () => {
  assert.equal(str({ lower: true })('  HELLO  ', 'name'), 'hello');
  assert.equal(str({ trim: false })(' x ', 'name'), ' x ');
  const s = str({ min: 2, max: 4, re: /^[a-z]+$/ });
  assert.equal(s('ab'), 'ab');
  assert.equal(s('abcd'), 'abcd');
  rejects(s, 2, 'name', 'must be a string');
  rejects(s, 'a', 'name', 'must be at least 2 characters');
  rejects(s, 'abcde', 'name', 'must be at most 4 characters');
  rejects(s, 'a1', 'name', 'has an invalid format');
  rejects(str(), 'a\nb', 'name', 'must be a single line');
  rejects(str(), 'a\0b', 'name', 'contains a NUL byte');
  rejects(str({ min: 1 }), '', 'name', 'is required');
});

test('int converts nonempty numeric strings and checks both bounds and type', () => {
  const n = int({ min: 2, max: 4 });
  assert.equal(n('2'), 2);
  assert.equal(n(4), 4);
  rejects(n, 1, 'count', 'must be between 2 and 4');
  rejects(n, '5', 'count', 'must be between 2 and 4');
  rejects(n, ' ', 'count', 'must be a whole number');
  rejects(n, 2.5, 'count', 'must be a whole number');
  rejects(n, 'nope', 'count', 'must be a whole number');
});

test('bool accepts documented forms and rejects other values', () => {
  const b = bool();
  for (const v of [true, 'true', 1, '1', 'on']) assert.equal(b(v), true);
  for (const v of [false, 'false', 0, '0', '', undefined, null]) assert.equal(b(v), false);
  rejects(b, 'yes', 'enabled', 'must be true or false');
});

test('oneOf validates membership', () => {
  const choice = oneOf(['a', 'b']);
  assert.equal(choice('b'), 'b');
  rejects(choice, 'c', 'mode', 'must be one of: a, b');
});

test('arr validates type, both size bounds, and indexed items', () => {
  const list = arr(int({ min: 1 }), { min: 1, max: 2 });
  assert.deepEqual(list([1, 2]), [1, 2]);
  rejects(list, {}, 'items', 'must be a list');
  rejects(list, [], 'items', 'must have 1–2 items');
  rejects(list, [1, 2, 3], 'items', 'must have 1–2 items');
  rejects(list, [0], 'items', 'must be between 1 and Infinity', 'items[0]');
});

test('obj validates fields, rejects unknown keys, and reports nested paths', () => {
  const schema = obj({ user: obj({ name: str({ min: 1 }) }) });
  assert.deepEqual(schema({ user: { name: 'Ada' } }), { user: { name: 'Ada' } });
  rejects(schema, [], '', 'must be an object');
  rejects(schema, { other: 1, user: { name: 'Ada' } }, '', 'is not allowed', 'other');
  rejects(schema, { user: { name: '' } }, '', 'is required', 'user.name');
});

test('optional uses defaults for empty values and otherwise delegates', () => {
  const maybe = optional(str(), 'fallback');
  for (const v of [undefined, null, '']) assert.equal(maybe(v, 'label'), 'fallback');
  assert.equal(maybe('ok', 'label'), 'ok');
  rejects(optional(int()), 'bad', 'age', 'must be a whole number');
  assert.equal(optional(str())(undefined), undefined);
});

test('map validates object type, entry limit, keys, values, and nested paths', () => {
  const m = map(str({ re: /^[a-z]+$/ }), int({ min: 1 }), { max: 2 });
  assert.deepEqual(m({ a: 1, b: '2' }), { a: 1, b: 2 });
  rejects(m, [], 'env', 'must be an object');
  rejects(m, { a: 1, b: 2, c: 3 }, 'env', 'has more than 2 entries');
  rejects(m, { 'a1': 1 }, 'env', 'has an invalid format', 'env.key');
  rejects(m, { a: 0 }, 'env', 'must be between 1 and Infinity', 'env.a');
});

test('password preserves whitespace and enforces minimum and maximum lengths', () => {
  const p = password({ min: 2 });
  assert.equal(p('  '), '  ');
  assert.equal(password()('12345678'), '12345678');
  assert.equal(password()('x'.repeat(256)).length, 256);
  rejects(p, 'x', 'password', 'must be at least 2 characters');
  rejects(password(), 'x'.repeat(257), 'password', 'must be at most 256 characters');
  rejects(password(), 12345678, 'password', 'must be a string');
});

test('RE, describe, and validate exports provide schema helpers', () => {
  assert.equal(RE.username.test('abc123'), true);
  assert.equal(RE.username.test('Abc'), false);
  const schema = str({ min: 2 });
  assert.deepEqual(describe(schema), { type: 'string', min: 2, max: 255 });
  assert.equal(describe(() => {}).type, 'value');
  assert.equal(validate(schema, 'ok'), 'ok');
});
