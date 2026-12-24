'use strict';
// Shared by both panels: the Terminal page (connects the emulator in vt.js to the panel's WebSocket) and
// CP.watchJob (follows the log of a background job) and the two forms of the MultiPHP INI Editor.
(function () {
  const { $, esc, html, rpc } = CP;
  const load = (tag, attrs) => new Promise((ok, bad) => {
    const el = Object.assign(document.createElement(tag), attrs);
    el.onload = ok; el.onerror = () => bad(new Error('The terminal could not be loaded')); document.head.append(el);
  });
  let ready = null;
  const assets = () => { ready = ready || Promise.all([load('link', { rel: 'stylesheet', href: '/common/vt.css' }), load('script', { src: '/common/vt.js' })]).catch((e) => { ready = null; throw e; }); return ready; };

  // read() returns { running, ok, log }. Resolves with ok when the job has ended and the dialog is closed.
  CP.watchJob = async (title, read) => {
    const body = html('<div><p><span class="badge">Running…</span></p><pre class="log" tabindex="0"></pre><p class="small muted">You can close this window: the job goes on.</p></div>');
    const log = $('pre', body); const state = $('.badge', body); const note = $('.muted', body);
    let ok = null; let open = true; let first = true;
    const poll = async () => {
      if (!open) return;
      try {
        const j = await read();
        if (!open) return;
        const end = first || log.scrollTop + log.clientHeight >= log.scrollHeight - 20; first = false;
        log.textContent = j.log || ''; if (end) log.scrollTop = log.scrollHeight;
        if (!j.running) { ok = j.ok; state.textContent = j.ok ? 'Finished' : 'Failed'; state.className = `badge ${j.ok ? 'ok' : 'err'}`; note.remove(); return; }
      } catch (e) { note.textContent = e.message; if (e.status === 404 || e.status === 401) return; }
      setTimeout(poll, 1200);
    };
    poll();
    await CP.modal({ title, body, wide: true, buttons: [{ label: 'Close', cls: 'primary', value: true }] });
    open = false;
    return ok;
  };

  // d: { file, version, content, directives, values, inherited }
  CP.iniForm = (el, d, save) => {
    const rows = d.directives.map((x) => {
      const own = x.key in d.values; const val = own ? d.values[x.key] : d.inherited[x.key] || ''; const on = /^(on|1|yes|true)$/i.test(val);
      const input = x.type === 'bool' ? `<select name="${esc(x.key)}" aria-label="${esc(x.key)}"><option value="On" ${on ? 'selected' : ''}>Enabled</option><option value="Off" ${on ? '' : 'selected'}>Disabled</option></select>`
        : `<input type="text" name="${esc(x.key)}" aria-label="${esc(x.key)}" value="${esc(val)}" spellcheck="false">`;
      return `<tr><td><b class="mono">${esc(x.key)}</b><br><span class="small muted">${esc(x.help)}</span></td><td>${input}</td><td><label class="check"><input type="checkbox" data-default="${esc(x.key)}" ${own ? '' : 'checked'}> Default</label></td></tr>`;
    });
    const f = html(`<form class="panel"><div class="ph">PHP ${esc(d.version)} <span class="small muted mono">${esc(d.file)}</span></div><div class="t-wrap"><table class="t"><thead><tr><th>PHP Directive</th><th>Setting</th><th></th></tr></thead><tbody>${rows.join('')}</tbody></table></div>
      <div class="pb"><button class="btn primary">Apply</button></div></form>`);
    const start = CP.formData(f);
    CP.$$('[data-default]', f).forEach((c) => {
      const i = $(`[name="${CSS.escape(c.dataset.default)}"]`, f);
      i.addEventListener('input', () => { c.checked = false; });
      c.onchange = () => { if (c.checked) { const val = d.inherited[i.name] || ''; i.value = i.tagName === 'SELECT' ? (/^(on|1|yes|true)$/i.test(val) ? 'On' : 'Off') : val; } };
    });
    f.onsubmit = async (e) => {
      e.preventDefault(); CP.clearErrors(f);
      const now = CP.formData(f); const values = {};
      CP.$$('[data-default]', f).forEach((c) => { const k = c.dataset.default; if (c.checked) { if (k in d.values) values[k] = 'default'; } else if (!(k in d.values) || now[k] !== start[k]) values[k] = now[k]; });
      if (!Object.keys(values).length) { CP.toast('Nothing was changed.'); return; }
      try { await CP.busy($('.btn', f), () => save(values)); CP.toast('PHP settings saved. They apply within a few seconds.'); Object.assign(d.values, values); for (const k of Object.keys(values)) if (values[k] === 'default') delete d.values[k]; Object.assign(start, now); } catch (er) { const i = er.field && $(`[name="${CSS.escape(er.field)}"]`, f); if (i) { i.classList.add('invalid'); i.focus(); } CP.fail(er); }
    };
    el.append(f);
  };
  CP.iniEditor = (el, d, save, help) => {
    const f = html(`<form class="panel"><div class="ph">PHP ${esc(d.version)} <span class="small muted mono">${esc(d.file)}</span></div><div class="pb">
      <label class="f"><span>File content</span><textarea name="content" rows="20" spellcheck="false" wrap="off"></textarea><span class="f-help">${esc(help)}</span></label><button class="btn primary">Save</button></div></form>`);
    $('textarea', f).value = d.content;
    f.onsubmit = async (e) => { e.preventDefault(); try { await CP.busy($('.btn', f), () => save($('textarea', f).value)); CP.toast('Saved'); } catch (er) { CP.showError(f, er); } };
    el.append(f);
  };

  CP.openTerminal = async (root) => {
    await assets();
    const bar = html('<div class="term-bar"><span class="badge">Connecting…</span><span class="muted small grow"></span><button class="btn sm">Reconnect</button></div>');
    const box = html('<div aria-label="Terminal" role="application"></div>');
    root.append(bar, box);
    const state = $('.badge', bar); const note = $('.grow', bar); const again = $('button', bar);
    const enc = new TextEncoder(); let ws = null;
    const show = (text, cls) => { state.textContent = text; state.className = `badge ${cls || ''}`; };
    const vt = new window.VTerminal(box, {
      onData: (d) => { if (ws && ws.readyState === 1) ws.send(enc.encode(d)); },
      onTitle: (t) => { note.textContent = t.slice(0, 120); },
    });
    const connect = async () => {
      if (ws) { ws.onclose = null; ws.close(); }
      show('Connecting…'); vt.fit();
      let t;
      try { t = await rpc('terminal.token'); } catch (e) { show('Not connected', 'err'); note.textContent = e.message; return; }
      if (!root.isConnected) return;
      const me = ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/terminal?t=${t.token}&cols=${vt.cols}&rows=${vt.rows}`);
      me.binaryType = 'arraybuffer';
      me.onopen = () => { show('Connected', 'ok'); vt.reset(); vt.focus(); };
      me.onmessage = (e) => vt.writeBytes(new Uint8Array(e.data));
      me.onclose = (e) => { if (me === ws) { show('Disconnected', 'err'); note.textContent = e.reason || 'The connection was closed.'; } };
    };
    again.onclick = connect;
    // Follow the size of the page; leave the shell when the page is left.
    let timer;
    const ro = new ResizeObserver(() => { clearTimeout(timer); timer = setTimeout(() => {
      if (!box.isConnected) return;
      const before = `${vt.cols}x${vt.rows}`; const s = vt.fit();
      if (`${s.cols}x${s.rows}` !== before && ws && ws.readyState === 1) ws.send(JSON.stringify({ resize: [s.cols, s.rows] }));
    }, 120); });
    ro.observe(box);
    window.addEventListener('hashchange', () => { ro.disconnect(); if (ws) { ws.onclose = null; ws.close(); } }, { once: true });
    await connect();
  };
}());
