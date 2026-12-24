'use strict';
// Panel languages. Pages are written in English; this replaces texts that match a translation exactly, as they
// appear. Values, code, table data and options that submit their own text are left alone. Untranslated text stays English.
(function () {
  const BUILT_IN = { en: 'English', bn: 'বাংলা', es: 'Español' }; const KEY = 'cp_lang';
  const SKIP = 'pre,code,textarea,script,style,.mono,.xterm,[contenteditable],[data-nt]'; const LIVE = 'button,.btn,.badge,th,label,dd > a';
  let words = null; let info = { default: 'en', custom: [] }; const done = new WeakMap();
  const saved = () => { try { return localStorage.getItem(KEY); } catch { return null; } };
  const names = () => ({ ...BUILT_IN, ...Object.fromEntries(info.custom.map((c) => [c.code, c.name])) });
  const code = () => { const c = saved() || info.default; return names()[c] ? c : 'en'; };
  const tr = (s) => (words && Object.hasOwn(words, s) ? words[s] : s);
  function node(n) {
    const p = n.parentElement; const s = n.data; const k = s.trim(); if (!p || !k || done.get(n) === s || !Object.hasOwn(words, k)) return;
    if (p.closest(SKIP) || (p.tagName === 'OPTION' && !p.hasAttribute('value')) || (p.closest('td,dd') && !p.closest(LIVE))) return;
    const t = s.replace(k, () => words[k]); done.set(n, t); if (t !== s) n.data = t;
  }
  function element(e) {
    for (const a of ['placeholder', 'aria-label', 'title']) { const x = e.getAttribute(a); if (x && Object.hasOwn(words, x) && words[x] !== x && !e.closest('[data-nt]')) e.setAttribute(a, words[x]); }
  }
  function walk(root) {
    if (root.nodeType === 3) { node(root); return; } if (root.nodeType !== 1) return; element(root); for (const e of root.querySelectorAll('[placeholder],[aria-label],[title]')) element(e);
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT); while (w.nextNode()) node(w.currentNode);
  }
  // Called once at start with what the server knows; the page is drawn after it.
  async function init(session) {
    info = { ...info, ...(session.languages || {}) }; const c = code(); if (c === 'en') return;
    const own = info.custom.find((x) => x.code === c);
    try {
      const base = BUILT_IN[c] ? await (await fetch(`/common/locales/${c}.json`)).json() : {}; const more = own ? await (await fetch(`/api/locale?code=${encodeURIComponent(c)}`)).json() : {};
      words = { ...base, ...(more.messages || {}) };
    } catch { return; }
    document.documentElement.lang = c; if (own && own.rtl) document.documentElement.dir = 'rtl';
    const F = window.CP_FEATURES; for (const t of [...F.CPANEL, ...F.WHM.flatMap((g) => g.items)]) t.keywords = `${t.keywords || ''} ${tr(t.title)}`.toLowerCase(); // search finds both names
    walk(document.body);
    new MutationObserver((list) => { for (const m of list) { if (m.type === 'characterData') node(m.target); else for (const n of m.addedNodes) walk(n); } }).observe(document.body, { subtree: true, childList: true, characterData: true });
  }
  const select = () => { const now = code(); const s = document.createElement('select'); s.dataset.nt = ''; s.name = 'language'; s.setAttribute('aria-label', 'Language'); for (const [c, n] of Object.entries(names())) { const o = document.createElement('option'); o.value = c; o.textContent = n; o.selected = c === now; s.append(o); } return s; };
  const set = (c) => { try { localStorage.setItem(KEY, c); } catch { /* private window */ } location.reload(); };
  CP.lang = { init, tr, code, names, select, set, builtIn: BUILT_IN,
    choose() { const body = CP.html('<div><label class="f"><span>Language</span></label><p class="small muted">Menus, titles and buttons are translated. Longer explanations are in English.</p></div>'); const s = select(); CP.$('label', body).append(s); return CP.modal({ title: 'Change Language', body, buttons: [{ label: 'Cancel', value: false }, { label: 'Save', cls: 'primary', action: () => set(s.value) }] }); },
    loginSelect() { const s = select(); s.className = 'login-lang'; s.onchange = () => set(s.value); return s; } };

  CP.views.change_language = (root) => {
    const f = CP.html('<form class="panel"><div class="ph">Change Language</div><div class="pb"><label class="f"><span>Language</span></label><p class="small muted">Menus, titles and buttons are translated. Longer explanations are in English. The choice is kept in this browser.</p><div class="btn-row"><button class="btn primary" type="submit">Save</button></div></div></form>');
    const s = select(); CP.$('label', f).append(s); f.onsubmit = (e) => { e.preventDefault(); set(s.value); }; root.append(f);
  };
  // Admin panel: the default for everybody, and languages of your own.
  CP.views.languages = async (root) => {
    const { $, esc, html, rpc } = CP; const d = await rpc('locales.list'); const all = { ...BUILT_IN, ...Object.fromEntries(d.custom.map((c) => [c.code, c.name])) };
    const def = html(`<form class="panel"><div class="ph">Default Language</div><div class="pb"><label class="f"><span>Language for new visitors</span><select name="code" data-nt>${Object.entries(all).map(([c, n]) => `<option value="${esc(c)}" ${c === d.default ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select><span class="f-help">Everyone can choose another one on the login page or in their menu.</span></label><div class="btn-row"><button class="btn primary" type="submit">Save</button></div></div></form>`);
    def.onsubmit = async (e) => { e.preventDefault(); try { await rpc('locales.setDefault', { code: CP.formData(def).code }); CP.toast('Saved'); } catch (er) { CP.fail(er); } };
    const save = (name, data) => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' })); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000); };
    const list = html('<div class="panel"><div class="ph">Your Translations</div><div class="pb"></div></div>');
    $('.pb', list).append(CP.table({ empty: 'You have not added any translations.', rows: d.custom, columns: [{ key: 'name', label: 'Language' }, { key: 'code', label: 'Code' }, { key: 'count', label: 'Texts' }, { key: 'a', label: 'Actions', sort: false, render: (r) => CP.actions([
      { label: 'Download', onClick: async () => { try { save(`${r.code}.json`, (await (await fetch(`/api/locale?code=${encodeURIComponent(r.code)}`)).json()).messages); } catch (e) { CP.fail(e); } } },
      { label: 'Delete', cls: 'danger', onClick: async () => { if (!await CP.confirm('Delete Translation', `Delete <b>${esc(r.name)}</b>?`, { label: 'Delete', danger: true })) return; try { await rpc('locales.delete', { code: r.code }); CP.route(); } catch (e) { CP.fail(e); } } }]) }] }));
    const add = html(`<form class="panel"><div class="ph">Add or Replace a Translation</div><div class="pb"><p>Download the list of texts, fill in the right side, and upload it here. To correct a built-in language, use its code (bn or es) and upload only the texts you want to change.</p>
      <div class="btn-row"><button type="button" class="btn dl">Download List of Texts</button></div><div class="grid2"><label class="f"><span>Code</span><input name="code" class="mono" placeholder="fr" spellcheck="false"></label><label class="f"><span>Name</span><input name="name" placeholder="Français"></label></div>
      <label class="f"><span>File (JSON)</span><input type="file" accept=".json,application/json"></label><label class="check"><input type="checkbox" name="rtl"> Written from right to left</label><div class="btn-row"><button class="btn primary" type="submit">Upload</button></div></div></form>`);
    $('.dl', add).onclick = async () => { try { save('texts.json', Object.fromEntries(Object.keys(await (await fetch('/common/locales/bn.json')).json()).map((k) => [k, '']))); } catch (e) { CP.fail(e); } };
    add.onsubmit = async (e) => {
      e.preventDefault(); CP.clearErrors(add); const f = CP.formData(add);
      try { const file = $('[type=file]', add).files[0]; if (!file) throw new Error('Choose a file'); let messages; try { messages = JSON.parse(await file.text()); } catch { throw new Error('The file is not valid JSON'); } const r = await rpc('locales.save', { code: f.code.trim(), name: f.name.trim(), rtl: !!f.rtl, json: JSON.stringify(messages) }); CP.toast(`${r.count} texts saved`); CP.route(); } catch (er) { CP.showError(add, er); }
    };
    root.append(def, list, add);
  };
}());
