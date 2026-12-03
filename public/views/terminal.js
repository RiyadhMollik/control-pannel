'use strict';
(() => {
  const { esc, api, $, toast, fail } = CP;

  // One live terminal connection; survives view switches until closed.
  let active = null; // { id, term, es, queue, sending }

  function b64ToBytes(b64) { const s = atob(b64); const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; }

  function connect(id, host) {
    const conn = { id, host, queue: '', sending: false, closed: false };
    host.textContent = '';
    const box = document.createElement('div'); box.className = 'term-box'; host.appendChild(box);
    const term = new window.VTerminal(box, {
      onData: (d) => { conn.queue += d; flush(); },
      onTitle: (t) => { const el = $('#t-title'); if (el) el.textContent = t; },
    });
    conn.term = term;
    // Send keystrokes in order, batching whatever piles up while a request is in flight.
    async function flush() {
      if (conn.sending || !conn.queue || conn.closed) return;
      conn.sending = true;
      const data = conn.queue; conn.queue = '';
      try { await api('/api/terminal/input', { id, data }); } catch (e) { fail(e); }
      conn.sending = false;
      if (conn.queue) flush();
    }
    const es = new EventSource(`/api/terminal/stream?id=${encodeURIComponent(id)}`);
    es.addEventListener('data', (e) => term.writeBytes(b64ToBytes(e.data)));
    es.addEventListener('exit', () => { term.write('\r\n\x1b[2m[process exited, press “New terminal” to start another]\x1b[0m\r\n'); es.close(); conn.closed = true; setState('exited'); });
    es.onerror = () => { if (es.readyState === EventSource.CLOSED) setState('disconnected'); };
    conn.es = es;
    return conn;
  }
  function setState(s) { const el = $('#t-state'); if (el) { el.textContent = s; el.className = `badge ${s === 'connected' ? 'green' : 'red'}`; } }

  async function sendSize() {
    if (!active) return;
    const { cols, rows } = active.term.fit();
    api('/api/terminal/resize', { id: active.id, cols, rows }).catch(() => {});
  }

  CP.views.terminal = async (el) => {
    el.innerHTML = `
      <div class="card term-card">
        <div class="toolbar">
          <b id="t-title">Terminal</b> <span class="badge" id="t-state">starting</span>
          <span class="spacer"></span>
          <select id="t-list" class="auto"></select>
          <button class="btn" id="t-new">+ New terminal</button>
          <button class="btn danger" id="t-close">Close session</button>
        </div>
        <div id="t-host" class="term-host"></div>
        <p class="muted small">A real shell running as <b>${esc($('#whoami').textContent.split('@')[0])}</b>. Ctrl+Shift+C / Ctrl+Shift+V to copy and paste. Sessions keep running when you leave this page and close after 30 minutes unwatched.</p>
      </div>`;
    const host = $('#t-host');

    async function attach(id) {
      if (active) { active.es.close(); active.closed = true; }
      active = connect(id, host);
      setState('connected');
      await refreshList(id);
      sendSize();
      active.term.focus();
    }
    async function refreshList(current) {
      const { terminals } = await api('/api/terminal/list');
      $('#t-list').innerHTML = terminals.map((t, i) => `<option value="${esc(t.id)}" ${t.id === current ? 'selected' : ''}>Session ${i + 1} (${new Date(t.created).toLocaleTimeString()})</option>`).join('');
      $('#t-list').classList.toggle('hidden', terminals.length < 2);
      return terminals;
    }
    async function openNew() {
      // Measure how many rows/cols fit, using a throwaway emulator in the same box size.
      host.textContent = '';
      const box = document.createElement('div'); box.className = 'term-box'; host.appendChild(box);
      const { cols, rows } = new window.VTerminal(box).fit();
      host.textContent = '';
      const { id } = await api('/api/terminal/open', { cols, rows });
      await attach(id);
    }

    $('#t-new').onclick = () => openNew().catch(fail);
    $('#t-list').onchange = (e) => attach(e.target.value).catch(fail);
    $('#t-close').onclick = async () => {
      if (!active) return;
      if (!(await CP.confirm('Close terminal', 'End this shell session? Anything running in it is stopped.', { ok: 'Close' }))) return;
      await api('/api/terminal/close', { id: active.id }).catch(fail);
      active.es.close(); active = null; host.textContent = ''; setState('closed');
      const left = await refreshList();
      if (left.length) attach(left[0].id); else toast('Session closed');
    };

    const ro = new ResizeObserver(() => { clearTimeout(ro.t); ro.t = setTimeout(sendSize, 150); });
    ro.observe(host);
    // Stop streaming when the user navigates to another page (the shell keeps running).
    const onNav = () => setTimeout(() => {
      if (host.isConnected) return;
      ro.disconnect(); window.removeEventListener('hashchange', onNav);
      // Only close the connection that belongs to this (now gone) page.
      if (active && active.host === host) { active.es.close(); active = null; }
    }, 0);
    window.addEventListener('hashchange', onNav);

    const existing = await refreshList();
    if (existing.length) await attach(existing[0].id); else await openNew();
  };
})();
