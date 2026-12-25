'use strict';
// Plugin pages and themes, for both panels.
(function () {
  const { $, esc, html } = CP; const root = document.documentElement; let set = [];
  CP.applyTheme = (t) => {
    for (const k of set) root.style.removeProperty(k); set = []; root.dataset.theme = t.base === 'dark' ? 'dark' : 'light';
    for (const [k, c] of Object.entries(t.colors || {})) if (/^[a-z-]+$/.test(k) && /^#[0-9a-f]{6}$/i.test(c)) { root.style.setProperty(`--${k}`, c); set.push(`--${k}`); }
  };
  CP.themeChoice = (d) => [{ id: 'light', name: 'Light' }, { id: 'dark', name: 'Dark' }, ...d.themes].map((t) => `<label class="check f"><input type="radio" name="theme" value="${esc(t.id)}" ${d.current.id === t.id ? 'checked' : ''}> ${esc(t.name)}${t.author ? ` <span class="muted small">by ${esc(t.author)}</span>` : ''}</label>`).join('<br>');
  // The frame has an origin of its own ("null"), so messages are matched by window, and only listed operations are run.
  CP.pluginTools = async () => (await CP.rpc('plugins.mine').catch(() => [])).map((p) => {
    const id = `plugin_${p.id}`;
    CP.views[id] = async (el) => {
      const f = html(`<iframe class="plugin-frame" title="${esc(p.name)}" sandbox="allow-scripts allow-forms allow-modals" src="/plugin/${esc(p.id)}"></iframe>`);
      const onMessage = async (e) => {
        if (!f.isConnected) { removeEventListener('message', onMessage); return; }
        const m = e.data; if (e.source !== f.contentWindow || !m || typeof m !== 'object') return;
        if (m.type === 'height') { f.style.height = `${Math.min(Math.max(Number(m.height) || 0, 120), 20000)}px`; return; }
        if (m.type !== 'call') return; const answer = (x) => f.contentWindow && f.contentWindow.postMessage({ type: 'answer', id: m.id, ...x }, '*');
        if (!p.operations.includes(m.operation)) { answer({ error: 'This plugin may not use that operation' }); return; }
        try { answer({ result: await CP.rpc(m.operation, m.args || {}) }); } catch (x) { answer({ error: x.message }); }
      };
      addEventListener('message', onMessage); el.append(f);
    };
    CP.TOOL_DESC[id] = p.about; return { id, title: p.name, icon: 'apps', keywords: `plugin ${p.about || ''}` };
  });
}());
