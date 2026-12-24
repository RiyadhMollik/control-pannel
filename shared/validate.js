'use strict';
// Tiny schema validator. Every argument that crosses into the root agent goes through this.
// A schema is a function (value, path) => cleanValue that throws ValidationError.

class ValidationError extends Error {
  constructor(path, msg) { super(`${path || 'value'}: ${msg}`); this.status = 400; this.field = path; }
}

// Attaches a description for the API reference; the schema itself stays a plain function.
const meta = (fn, m) => Object.assign(fn, { meta: m });
const describe = (schema) => (schema && schema.meta) || { type: 'value' };

const str = ({ re, min = 0, max = 255, trim = true, lower = false, oneLine = true } = {}) => meta((v, p) => {
  if (typeof v !== 'string') throw new ValidationError(p, 'must be a string');
  let s = trim ? v.trim() : v;
  if (lower) s = s.toLowerCase();
  if (s.includes('\0')) throw new ValidationError(p, 'contains a NUL byte');
  if (oneLine && /[\r\n]/.test(s)) throw new ValidationError(p, 'must be a single line');
  if (s.length < min) throw new ValidationError(p, min === 1 ? 'is required' : `must be at least ${min} characters`);
  if (s.length > max) throw new ValidationError(p, `must be at most ${max} characters`);
  if (re && !re.test(s)) throw new ValidationError(p, 'has an invalid format');
  return s;
}, { type: 'string', min, max });
const int = ({ min = -Infinity, max = Infinity } = {}) => meta((v, p) => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (!Number.isInteger(n)) throw new ValidationError(p, 'must be a whole number');
  if (n < min || n > max) throw new ValidationError(p, `must be between ${min} and ${max}`);
  return n;
}, { type: 'integer', ...(min !== -Infinity && { min }), ...(max !== Infinity && { max }) });
const bool = () => meta((v, p) => {
  if (v === true || v === 'true' || v === 1 || v === '1' || v === 'on') return true;
  if (v === false || v === 'false' || v === 0 || v === '0' || v === '' || v === undefined || v === null) return false;
  throw new ValidationError(p, 'must be true or false');
}, { type: 'boolean' });
const oneOf = (values) => meta((v, p) => {
  if (!values.includes(v)) throw new ValidationError(p, `must be one of: ${values.join(', ')}`);
  return v;
}, { type: 'choice', values });
const arr = (item, { max = 1000, min = 0 } = {}) => meta((v, p) => {
  if (!Array.isArray(v)) throw new ValidationError(p, 'must be a list');
  if (v.length < min || v.length > max) throw new ValidationError(p, `must have ${min}–${max} items`);
  return v.map((x, i) => item(x, `${p}[${i}]`));
}, { type: 'list', item: describe(item), min, max });
const obj = (shape, { extra = false } = {}) => meta((v, p) => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ValidationError(p, 'must be an object');
  const out = {};
  for (const [k, schema] of Object.entries(shape)) out[k] = schema(v[k], p ? `${p}.${k}` : k);
  if (!extra) for (const k of Object.keys(v)) if (!(k in shape)) throw new ValidationError(p ? `${p}.${k}` : k, 'is not allowed');
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}, { type: 'object', fields: Object.fromEntries(Object.entries(shape).map(([k, s]) => [k, describe(s)])) });
const optional = (schema, dflt) => meta((v, p) => (v === undefined || v === null || v === '' ? dflt : schema(v, p)), { ...describe(schema), optional: true, ...(dflt !== undefined && { default: dflt }) });
// Map of string keys to values (e.g. env vars, features).
const map = (keySchema, valSchema, { max = 200 } = {}) => meta((v, p) => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ValidationError(p, 'must be an object');
  const keys = Object.keys(v);
  if (keys.length > max) throw new ValidationError(p, `has more than ${max} entries`);
  const out = {};
  for (const k of keys) out[keySchema(k, `${p}.key`)] = valSchema(v[k], `${p}.${k}`);
  return out;
}, { type: 'map', item: describe(valSchema), max });

// Common formats (shared by agent and UI hints).
const RE = {
  username: /^[a-z][a-z0-9]{0,15}$/, // cPanel style: lowercase, starts with letter, max 16
  panelUser: /^[a-z][a-z0-9_.-]{1,31}$/,
  // Not *.error: the access log of x.com.error would have the name of x.com's error log.
  domain: /^(?!.*\.error$)(?=.{1,253}$)(?!-)([a-z0-9-]{1,63}(?<!-)\.)+[a-z]{2,63}$/,
  hostname: /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/,
  email: /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@([a-z0-9-]{1,63}\.)+[a-z]{2,63}$/,
  ipv4: /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/,
  packageName: /^[A-Za-z0-9 _.-]{1,64}$/,
  dbName: /^[a-z0-9_]{1,64}$/,
  color: /^#[0-9a-fA-F]{6}$/,
};
const password = ({ min = 8 } = {}) => str({ min, max: 256, trim: false });

function validate(schema, value, path = '') { return schema(value, path); }

module.exports = { ValidationError, str, int, bool, oneOf, arr, obj, optional, map, password, RE, validate, describe };
