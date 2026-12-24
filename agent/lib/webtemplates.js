'use strict';
// Pages root can edit in the admin panel: the page for unknown hosts, the "suspended" page, and the files a
// new account starts with. Edited versions are kept in /etc/cp/web-templates, so panel updates keep them.
const fs = require('fs');
const path = require('path');
const paths = require('../paths');

const DIR = path.join(paths.etc, 'web-templates');
const SKEL = path.join(DIR, 'skel');
const PAGES = {
  default: { live: '/usr/share/cp/default/index.html', stock: 'default-index.html' },
  suspended: { live: '/usr/share/cp/suspended.html', stock: 'suspended.html' },
};
const NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/;
const stock = (f) => fs.readFileSync(path.join(paths.templates, f), 'utf8');
const own = (page) => path.join(DIR, `${page}.html`);

function read(page) { return fs.existsSync(own(page)) ? { content: fs.readFileSync(own(page), 'utf8'), edited: true } : { content: stock(PAGES[page].stock), edited: false }; }
function put(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.new`; fs.writeFileSync(tmp, content, { mode: 0o644 }); fs.renameSync(tmp, file);
}
function save(page, content) { put(own(page), content); put(PAGES[page].live, content); }
function reset(page) { fs.rmSync(own(page), { force: true }); put(PAGES[page].live, stock(PAGES[page].stock)); }
// The installer puts the stock pages back on every update: write the edited ones over them.
function reapply() { for (const p of Object.keys(PAGES)) if (fs.existsSync(own(p))) put(PAGES[p].live, fs.readFileSync(own(p))); }

function skeleton() {
  if (!fs.existsSync(SKEL)) return [{ name: 'index.html', content: stock('default-index.html') }];
  return fs.readdirSync(SKEL).filter((n) => NAME.test(n)).sort().map((name) => ({ name, content: fs.readFileSync(path.join(SKEL, name), 'utf8') }));
}
function saveSkeleton(files) {
  const tmp = `${SKEL}.new`;
  fs.rmSync(tmp, { recursive: true, force: true }); fs.mkdirSync(tmp, { recursive: true, mode: 0o755 });
  for (const f of files) fs.writeFileSync(path.join(tmp, f.name), f.content, { mode: 0o644 });
  fs.rmSync(SKEL, { recursive: true, force: true }); fs.renameSync(tmp, SKEL);
}
function resetSkeleton() { fs.rmSync(SKEL, { recursive: true, force: true }); }

module.exports = { PAGES, NAME, read, save, reset, reapply, skeleton, saveSkeleton, resetSkeleton, skeletonEdited: () => fs.existsSync(SKEL) };
