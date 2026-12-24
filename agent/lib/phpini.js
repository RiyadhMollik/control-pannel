'use strict';
// php.ini directives the panel lets people change, with a check for every value. Anything not listed is
// refused, so the settings that keep accounts apart (open_basedir, disable_functions, extension loading,
// upload and session folders) can never be reached from here. The FPM pools also set those as admin
// values, which .user.ini cannot override.
const bool = (s) => (/^(on|1|yes|true)$/i.test(s) ? 'On' : /^(off|0|no|false|)$/i.test(s) ? 'Off' : null);
const int = (lo, hi) => (s) => (/^-?\d{1,9}$/.test(s) && Number(s) >= lo && Number(s) <= hi ? String(Number(s)) : null);
const size = (s) => (/^\d{1,9}[KMG]?$/i.test(s) ? s.toUpperCase() : null);
const re = (r) => (s) => (r.test(s) ? s : null);
const errors = re(/^(\d{1,5}|~?E_[A-Z_]+(\s*[&|^]\s*~?E_[A-Z_]+){0,16})$/);

// scope 'dir': allowed in .user.ini; 'server': php.ini only (admin panel).
const D = {
  display_errors: ['Show PHP errors on the page', 'bool', bool, 'dir', true],
  error_reporting: ['Which errors are reported', 'text', errors, 'dir', true],
  memory_limit: ['Most memory one script may use', 'size', (s) => (s === '-1' ? '-1' : size(s)), 'dir', true],
  max_execution_time: ['Longest run time of a script, in seconds', 'int', int(0, 86400), 'dir', true],
  max_input_time: ['Longest time to read the request, in seconds (-1: same as run time)', 'int', int(-1, 86400), 'dir', true],
  max_input_vars: ['Most form fields accepted in one request', 'int', int(1, 1000000), 'dir', true],
  post_max_size: ['Largest request body', 'size', size, 'dir', true],
  upload_max_filesize: ['Largest uploaded file (keep it below post_max_size)', 'size', size, 'dir', true],
  'session.gc_maxlifetime': ['Seconds after which an unused session is dropped', 'int', int(1, 31536000), 'dir', true],
  'zlib.output_compression': ['Compress pages in PHP', 'bool', bool, 'dir', true],
  short_open_tag: ['Accept the short opening tag <?', 'bool', bool, 'dir', true],
  'date.timezone': ['Time zone, for example Asia/Dhaka', 'text', re(/^([A-Za-z]+(\/[A-Za-z0-9_+-]+){0,2})?$/), 'dir', true],
  display_startup_errors: ['', 'bool', bool, 'dir'], html_errors: ['', 'bool', bool, 'dir'], log_errors_max_len: ['', 'int', int(0, 1000000), 'dir'],
  default_charset: ['', 'text', re(/^[A-Za-z0-9._-]{0,40}$/), 'dir'], default_mimetype: ['', 'text', re(/^[a-z]+\/[a-z0-9.+-]+$/), 'dir'],
  default_socket_timeout: ['', 'int', int(1, 3600), 'dir'], output_buffering: ['', 'text', (s) => bool(s) || size(s), 'dir'], implicit_flush: ['', 'bool', bool, 'dir'],
  'zlib.output_compression_level': ['', 'int', int(-1, 9), 'dir'], arg_separator: null,
  'session.cookie_lifetime': ['', 'int', int(0, 31536000), 'dir'], 'session.cookie_httponly': ['', 'bool', bool, 'dir'], 'session.cookie_secure': ['', 'bool', bool, 'dir'],
  'session.cookie_samesite': ['', 'text', re(/^(Lax|Strict|None|)$/), 'dir'], 'session.use_strict_mode': ['', 'bool', bool, 'dir'], 'session.name': ['', 'text', re(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/), 'dir'],
  'mbstring.language': ['', 'text', re(/^[A-Za-z-]{1,30}$/), 'dir'], precision: ['', 'int', int(-1, 40), 'dir'], serialize_precision: ['', 'int', int(-1, 40), 'dir'],
  auto_prepend_file: ['', 'text', re(/^("?)\/home\/[A-Za-z0-9._\/ -]+\1$|^(none)?$/), 'dir'], auto_append_file: ['', 'text', re(/^("?)\/home\/[A-Za-z0-9._\/ -]+\1$|^(none)?$/), 'dir'],
  'opcache.enable': ['Keep compiled scripts in memory', 'bool', bool, 'dir'],
  allow_url_fopen: ['Let scripts open remote addresses like files', 'bool', bool, 'server', true],
  allow_url_include: ['Let scripts include remote code (unsafe)', 'bool', bool, 'server', true],
  file_uploads: ['Accept file uploads', 'bool', bool, 'server', true],
  max_file_uploads: ['Most files in one upload', 'int', int(1, 10000), 'server', true],
};
delete D.arg_separator;

const bad = (msg, field) => Object.assign(new Error(msg), { status: 400, field });
function clean(key, value, scope) {
  const d = Object.hasOwn(D, key) ? D[key] : null;
  if (!d || (scope === 'dir' && d[3] !== 'dir')) throw bad(`${key} cannot be changed here`, key);
  const val = d[2](String(value).trim());
  if (val === null) throw bad(`${key}: "${String(value).slice(0, 60)}" is not a valid value`, key);
  return val;
}
const LINE = /^\s*([A-Za-z0-9_.]+)\s*=\s*(.*?)\s*$/;
function unquote(s) { const m = s.match(/^"([^"]*)"\s*(;.*)?$/); return m ? m[1] : s.replace(/\s+;.*$/, '').trim(); }
function values(text) {
  const out = {};
  for (const l of text.split(/\r?\n/)) { const m = !/^\s*[;[]/.test(l) && l.match(LINE); if (m && Object.hasOwn(D, m[1])) out[m[1]] = unquote(m[2]); }
  return out;
}
// Changes directives in place and keeps every other line; null removes the line.
function merge(text, set) {
  const left = new Map(Object.entries(set)); const out = [];
  for (const l of text.replace(/\n$/, '').split('\n')) {
    const m = !/^\s*[;[]/.test(l) && l.match(LINE);
    if (m && m[1] in set) { if (left.has(m[1]) && set[m[1]] !== null) out.push(line(m[1], set[m[1]])); left.delete(m[1]); } else out.push(l);
  }
  for (const [k, val] of left) if (val !== null) out.push(line(k, val));
  return `${out.join('\n').replace(/^\n+/, '')}\n`;
}
const line = (k, val) => `${k} = ${/^[A-Za-z0-9_.&|~^ +-]*$/.test(val) && val !== '' ? val : `"${val.replace(/"/g, '')}"`}`;
// The free-text editor of the hosting panel: comments and listed directives only.
function checkUserIni(text) {
  text.split(/\r?\n/).forEach((l, i) => {
    if (!l.trim() || /^\s*;/.test(l)) return;
    const m = l.match(LINE);
    if (!m || /\$\{/.test(l)) throw bad(`Line ${i + 1} is not "directive = value"`, 'content');
    try { clean(m[1], unquote(m[2]), 'dir'); } catch (e) { throw bad(`Line ${i + 1}: ${e.message}`, 'content'); }
  });
}
const basics = (scope) => Object.entries(D).filter(([, d]) => d[4] && (scope !== 'dir' || d[3] === 'dir')).map(([key, d]) => ({ key, help: d[0], type: d[1] }));
const DEFAULTS = { display_errors: 'On', error_reporting: 'E_ALL', memory_limit: '128M', max_execution_time: '30', max_input_time: '-1', max_input_vars: '1000', post_max_size: '8M',
  upload_max_filesize: '2M', 'session.gc_maxlifetime': '1440', 'zlib.output_compression': 'Off', short_open_tag: 'On', 'date.timezone': '', allow_url_fopen: 'On', allow_url_include: 'Off', file_uploads: 'On', max_file_uploads: '20' };

module.exports = { clean, values, merge, checkUserIni, basics, DEFAULTS };
