'use strict';
/* A compact xterm-compatible terminal emulator (no dependencies).
   Handles: cursor movement, erase, insert/delete, scroll regions, alternate screen
   (vim/top/nano/htop), SGR colours (16/256/truecolor), bracketed paste, application
   cursor keys, DSR/DA replies, OSC titles, scrollback. Rendering uses DOM + CSSOM so it
   works under a strict Content-Security-Policy (no inline style attributes). */
(() => {
  const PALETTE = (() => {
    const base = ['#1d1f21', '#cc6666', '#8abe5c', '#e6c06b', '#6c9bd2', '#b294bb', '#62b6b0', '#c5c8c6',
      '#666a70', '#ff7b7b', '#b5e37b', '#ffe08a', '#8fbcff', '#d7a9e0', '#8ee0da', '#ffffff'];
    const p = base.slice();
    const lv = [0, 95, 135, 175, 215, 255];
    for (let r = 0; r < 6; r++) for (let g = 0; g < 6; g++) for (let b = 0; b < 6; b++) p.push(`rgb(${lv[r]},${lv[g]},${lv[b]})`);
    for (let i = 0; i < 24; i++) { const v = 8 + i * 10; p.push(`rgb(${v},${v},${v})`); }
    return p;
  })();
  const DEF = { fg: null, bg: null, bold: false, dim: false, italic: false, underline: false, inverse: false };
  const blank = (attr) => ({ ch: ' ', a: attr });
  const sameAttr = (x, y) => x === y || (x.fg === y.fg && x.bg === y.bg && x.bold === y.bold && x.dim === y.dim && x.italic === y.italic && x.underline === y.underline && x.inverse === y.inverse);

  class Terminal {
    constructor(el, { onData, onTitle, scrollback = 2000 } = {}) {
      this.el = el; this.onData = onData || (() => {}); this.onTitle = onTitle || (() => {});
      this.maxScrollback = scrollback;
      el.classList.add('vt');
      el.tabIndex = 0;
      this.backEl = document.createElement('div'); this.backEl.className = 'vt-back';
      this.screenEl = document.createElement('div'); this.screenEl.className = 'vt-screen';
      this.input = document.createElement('textarea'); this.input.className = 'vt-input'; this.input.setAttribute('autocapitalize', 'off'); this.input.setAttribute('autocomplete', 'off'); this.input.spellcheck = false;
      el.append(this.backEl, this.screenEl, this.input);
      this.decoder = new TextDecoder('utf-8');
      this.cols = 80; this.rows = 24;
      this.reset();
      this.bindKeys();
      el.addEventListener('mouseup', () => { if (!String(window.getSelection())) this.focus(); });
    }

    // ---------- state ----------
    reset() {
      this.attr = { ...DEF };
      this.main = this.makeScreen(); this.alt = this.makeScreen(); this.buf = this.main;
      this.x = 0; this.y = 0; this.wrapPending = false;
      this.top = 0; this.bottom = this.rows - 1;
      this.saved = null; this.cursorVisible = true; this.appCursor = false; this.bracketed = false; this.autowrap = true;
      this.state = 0; this.params = ''; this.osc = '';
      this.dirty = new Set(); for (let i = 0; i < this.rows; i++) this.dirty.add(i);
      this.schedule();
    }
    makeScreen() { return Array.from({ length: this.rows }, () => this.makeLine()); }
    makeLine(attr = DEF) { return Array.from({ length: this.cols }, () => blank(attr)); }
    measure() {
      const probe = document.createElement('span'); probe.className = 'vt-probe'; probe.textContent = 'W'.repeat(50);
      this.el.appendChild(probe);
      const r = probe.getBoundingClientRect(); probe.parentNode.removeChild(probe);
      return { w: r.width / 50 || 8, h: r.height || 17 };
    }
    fit() {
      const { w, h } = this.measure();
      const cs = getComputedStyle(this.el);
      const cols = Math.max(20, Math.floor((this.el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - 14) / w));
      const rows = Math.max(5, Math.floor((this.el.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom)) / h));
      this.resize(cols, rows);
      return { cols, rows };
    }
    resize(cols, rows) {
      if (cols === this.cols && rows === this.rows) return;
      const fix = (scr, keepBottom) => {
        for (const line of scr) { while (line.length < cols) line.push(blank(DEF)); line.length = cols; }
        while (scr.length < rows) scr.push(Array.from({ length: cols }, () => blank(DEF)));
        while (scr.length > rows) { const l = keepBottom && this.y > 0 ? scr.shift() : scr.pop(); if (keepBottom && this.y > 0 && scr === this.main) { this.pushScrollback(l); this.y--; } }
      };
      fix(this.main, this.buf === this.main); fix(this.alt, false);
      this.cols = cols; this.rows = rows; this.top = 0; this.bottom = rows - 1;
      this.x = Math.min(this.x, cols - 1); this.y = Math.min(this.y, rows - 1);
      this.screenEl.textContent = ''; this.rowEls = null;
      for (let i = 0; i < rows; i++) this.dirty.add(i);
      this.schedule();
    }

    // ---------- output ----------
    writeBytes(bytes) { this.write(this.decoder.decode(bytes, { stream: true })); }
    write(s) {
      for (let i = 0; i < s.length; i++) {
        const c = s[i]; const code = c.charCodeAt(0);
        switch (this.state) {
          case 0: // ground
            if (code === 0x1b) { this.state = 1; }
            else if (code < 0x20 || code === 0x7f) this.control(code);
            else {
              // keep surrogate pairs together
              let ch = c; if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) { ch += s[++i]; }
              this.print(ch);
            }
            break;
          case 1: // after ESC
            this.state = 0;
            if (c === '[') { this.state = 2; this.params = ''; }
            else if (c === ']') { this.state = 3; this.osc = ''; }
            else if (c === '(' || c === ')' || c === '*' || c === '+') this.state = 4; // charset: skip next char
            else if (c === 'P' || c === '_' || c === '^') { this.state = 5; } // DCS/APC/PM: skip to ST
            else this.escape(c);
            break;
          case 2: // CSI
            if (code >= 0x40 && code <= 0x7e) { this.state = 0; this.csi(c, this.params); }
            else if (code === 0x1b) this.state = 1;
            else if (code < 0x20) this.control(code);
            else this.params += c;
            break;
          case 3: // OSC: ends with BEL or ESC \
            if (code === 0x07) { this.state = 0; this.oscDone(); }
            else if (code === 0x1b) { this.state = 6; }
            else if (this.osc.length < 4096) this.osc += c;
            break;
          case 6: this.state = 0; this.oscDone(); if (c !== '\\') i--; break; // ESC inside OSC
          case 4: this.state = 0; break;
          case 5: if (code === 0x07) this.state = 0; else if (code === 0x1b) this.state = 7; break;
          case 7: this.state = c === '\\' ? 0 : 5; break;
          default: this.state = 0;
        }
      }
      this.schedule();
    }
    oscDone() {
      const m = /^([02]);(.*)$/s.exec(this.osc);
      if (m) this.onTitle(m[2]);
    }
    control(code) {
      switch (code) {
        case 0x0d: this.x = 0; this.wrapPending = false; break;
        case 0x0a: case 0x0b: case 0x0c: this.lineFeed(); break;
        case 0x08: if (this.x > 0) this.x--; this.wrapPending = false; this.dirty.add(this.y); break;
        case 0x09: this.x = Math.min(this.cols - 1, (Math.floor(this.x / 8) + 1) * 8); break;
        default: // BEL, SO, SI etc.: ignore
      }
    }
    print(ch) {
      if (this.wrapPending) { this.wrapPending = false; if (this.autowrap) { this.x = 0; this.lineFeed(); } }
      this.buf[this.y][this.x] = { ch, a: this.attr };
      this.dirty.add(this.y);
      if (this.x === this.cols - 1) this.wrapPending = true; else this.x++;
    }
    lineFeed() {
      this.wrapPending = false;
      if (this.y === this.bottom) this.scrollUp(1);
      else if (this.y < this.rows - 1) this.y++;
    }
    scrollUp(n) {
      for (let k = 0; k < n; k++) {
        const line = this.buf.splice(this.top, 1)[0];
        if (this.buf === this.main && this.top === 0) this.pushScrollback(line);
        this.buf.splice(this.bottom, 0, this.makeLine(this.attr.bg ? { ...DEF, bg: this.attr.bg } : DEF));
      }
      for (let i = this.top; i <= this.bottom; i++) this.dirty.add(i);
    }
    scrollDown(n) {
      for (let k = 0; k < n; k++) {
        this.buf.splice(this.bottom, 1);
        this.buf.splice(this.top, 0, this.makeLine());
      }
      for (let i = this.top; i <= this.bottom; i++) this.dirty.add(i);
    }
    pushScrollback(line) {
      this.backEl.appendChild(this.renderLine(line, -1));
      while (this.backEl.childNodes.length > this.maxScrollback) this.backEl.removeChild(this.backEl.firstChild);
    }
    escape(c) {
      switch (c) {
        case '7': this.saveCursor(); break;
        case '8': this.restoreCursor(); break;
        case 'D': this.lineFeed(); break;
        case 'E': this.x = 0; this.lineFeed(); break;
        case 'M': if (this.y === this.top) this.scrollDown(1); else if (this.y > 0) this.y--; break;
        case 'c': this.backEl.textContent = ''; this.reset(); break;
        default: // '=', '>' keypad modes etc.
      }
    }
    saveCursor() { this.saved = { x: this.x, y: this.y, attr: this.attr }; }
    restoreCursor() { if (this.saved) { this.x = this.saved.x; this.y = this.saved.y; this.attr = this.saved.attr; this.wrapPending = false; } }
    eraseLine(y, from, to) {
      const line = this.buf[y]; const a = this.attr.bg ? { ...DEF, bg: this.attr.bg } : DEF;
      for (let x = Math.max(0, from); x <= Math.min(this.cols - 1, to); x++) line[x] = blank(a);
      this.dirty.add(y);
    }
    csi(final, raw) {
      const priv = /^[?>=!]/.test(raw) ? raw[0] : '';
      const ps = (priv ? raw.slice(1) : raw).split(';').map((v) => (v === '' ? NaN : parseInt(v, 10)));
      const p = (i, d = 1) => (Number.isNaN(ps[i]) || ps[i] === undefined || ps[i] === 0 ? d : ps[i]);
      const clampY = () => { this.y = Math.max(0, Math.min(this.rows - 1, this.y)); };
      const clampX = () => { this.x = Math.max(0, Math.min(this.cols - 1, this.x)); };
      this.dirty.add(this.y);
      switch (final) {
        case 'A': this.y = Math.max(this.y < this.top ? 0 : this.top, this.y - p(0)); break;
        case 'B': case 'e': this.y = Math.min(this.y > this.bottom ? this.rows - 1 : this.bottom, this.y + p(0)); break;
        case 'C': case 'a': this.x += p(0); clampX(); break;
        case 'D': this.x -= p(0); clampX(); break;
        case 'E': this.y += p(0); this.x = 0; clampY(); break;
        case 'F': this.y -= p(0); this.x = 0; clampY(); break;
        case 'G': case '`': this.x = p(0) - 1; clampX(); break;
        case 'd': this.y = p(0) - 1; clampY(); break;
        case 'H': case 'f': this.y = p(0) - 1; this.x = p(1) - 1; clampY(); clampX(); break;
        case 'J': {
          const m = Number.isNaN(ps[0]) ? 0 : ps[0];
          if (m === 0) { this.eraseLine(this.y, this.x, this.cols - 1); for (let y = this.y + 1; y < this.rows; y++) this.eraseLine(y, 0, this.cols - 1); }
          else if (m === 1) { this.eraseLine(this.y, 0, this.x); for (let y = 0; y < this.y; y++) this.eraseLine(y, 0, this.cols - 1); }
          else { for (let y = 0; y < this.rows; y++) this.eraseLine(y, 0, this.cols - 1); if (m === 3) this.backEl.textContent = ''; }
          break;
        }
        case 'K': {
          const m = Number.isNaN(ps[0]) ? 0 : ps[0];
          if (m === 0) this.eraseLine(this.y, this.x, this.cols - 1);
          else if (m === 1) this.eraseLine(this.y, 0, this.x);
          else this.eraseLine(this.y, 0, this.cols - 1);
          break;
        }
        case 'X': this.eraseLine(this.y, this.x, this.x + p(0) - 1); break;
        case 'P': { const l = this.buf[this.y]; l.splice(this.x, Math.min(p(0), this.cols - this.x)); while (l.length < this.cols) l.push(blank(DEF)); break; }
        case '@': { const l = this.buf[this.y]; for (let k = 0; k < Math.min(p(0), this.cols - this.x); k++) l.splice(this.x, 0, blank(DEF)); l.length = this.cols; break; }
        case 'L': if (this.y >= this.top && this.y <= this.bottom) { const t = this.top; this.top = this.y; this.scrollDown(Math.min(p(0), this.bottom - this.y + 1)); this.top = t; } break;
        case 'M': // delete lines inside the scroll region (never feeds scrollback)
          if (this.y >= this.top && this.y <= this.bottom) {
            for (let k = 0; k < Math.min(p(0), this.bottom - this.y + 1); k++) { this.buf.splice(this.y, 1); this.buf.splice(this.bottom, 0, this.makeLine()); }
            for (let i = this.y; i <= this.bottom; i++) this.dirty.add(i);
          }
          break;
        case 'S': this.scrollUp(p(0)); break;
        case 'T': if (!priv) this.scrollDown(p(0)); break;
        case 'r': if (!priv) { this.top = p(0) - 1; this.bottom = (Number.isNaN(ps[1]) || !ps[1] ? this.rows : ps[1]) - 1; if (this.top >= this.bottom) { this.top = 0; this.bottom = this.rows - 1; } this.x = 0; this.y = 0; } break;
        case 's': if (!priv) this.saveCursor(); break;
        case 'u': if (!priv) this.restoreCursor(); break;
        case 'm': if (!priv) this.sgr(ps); break;
        case 'n': if (ps[0] === 6) this.onData(`\x1b[${this.y + 1};${this.x + 1}R`); else if (ps[0] === 5) this.onData('\x1b[0n'); break;
        case 'c': if (priv === '>') this.onData('\x1b[>0;276;0c'); else if (!priv) this.onData('\x1b[?1;2c'); break;
        case 'h': case 'l': if (priv === '?') this.mode(ps, final === 'h'); break;
        default: // t, q, etc.: ignore
      }
      this.wrapPending = false;
      this.dirty.add(this.y);
    }
    mode(ps, on) {
      for (const m of ps) {
        if (m === 1) this.appCursor = on;
        else if (m === 7) this.autowrap = on;
        else if (m === 25) { this.cursorVisible = on; this.dirty.add(this.y); }
        else if (m === 2004) this.bracketed = on;
        else if (m === 1049 || m === 47 || m === 1047) {
          if (on && this.buf !== this.alt) { if (m === 1049) this.saveCursor(); this.alt = this.makeScreen(); this.buf = this.alt; }
          else if (!on && this.buf === this.alt) { this.buf = this.main; if (m === 1049) this.restoreCursor(); }
          this.top = 0; this.bottom = this.rows - 1;
          for (let i = 0; i < this.rows; i++) this.dirty.add(i);
          this.el.classList.toggle('vt-alt', this.buf === this.alt);
        }
      }
    }
    sgr(ps) {
      let a = { ...this.attr };
      if (!ps.length || (ps.length === 1 && Number.isNaN(ps[0]))) ps = [0];
      for (let i = 0; i < ps.length; i++) {
        const n = Number.isNaN(ps[i]) ? 0 : ps[i];
        if (n === 0) a = { ...DEF };
        else if (n === 1) a.bold = true; else if (n === 2) a.dim = true; else if (n === 3) a.italic = true;
        else if (n === 4) a.underline = true; else if (n === 7) a.inverse = true;
        else if (n === 22) { a.bold = false; a.dim = false; } else if (n === 23) a.italic = false;
        else if (n === 24) a.underline = false; else if (n === 27) a.inverse = false;
        else if (n >= 30 && n <= 37) a.fg = n - 30; else if (n >= 90 && n <= 97) a.fg = n - 90 + 8; else if (n === 39) a.fg = null;
        else if (n >= 40 && n <= 47) a.bg = n - 40; else if (n >= 100 && n <= 107) a.bg = n - 100 + 8; else if (n === 49) a.bg = null;
        else if (n === 38 || n === 48) {
          let col = null;
          if (ps[i + 1] === 5) { col = ps[i + 2]; i += 2; }
          else if (ps[i + 1] === 2) { col = `rgb(${ps[i + 2] | 0},${ps[i + 3] | 0},${ps[i + 4] | 0})`; i += 4; }
          if (n === 38) a.fg = col; else a.bg = col;
        }
      }
      this.attr = a;
    }

    // ---------- rendering ----------
    schedule() { if (!this.raf) this.raf = requestAnimationFrame(() => { this.raf = null; this.render(); }); }
    colour(c) { return typeof c === 'number' ? PALETTE[c] : c; }
    renderLine(line, cursorX) {
      const row = document.createElement('div'); row.className = 'vt-row';
      let i = 0;
      while (i < line.length) {
        const a = line[i].a; let text = '';
        const isCur = i === cursorX;
        if (isCur) { text = line[i].ch; i++; }
        else { while (i < line.length && i !== cursorX && sameAttr(line[i].a, a)) { text += line[i].ch; i++; } }
        const span = document.createElement('span');
        span.textContent = text;
        let fg = a.fg; let bg = a.bg;
        if (a.bold && typeof fg === 'number' && fg < 8) fg += 8;
        if (a.inverse) { [fg, bg] = [bg ?? 'var(--vt-bg)', fg ?? 'var(--vt-fg)']; }
        if (fg !== null && fg !== undefined) span.style.color = this.colour(fg);
        if (bg !== null && bg !== undefined) span.style.backgroundColor = this.colour(bg);
        if (a.bold) span.style.fontWeight = '700';
        if (a.dim) span.style.opacity = '0.7';
        if (a.italic) span.style.fontStyle = 'italic';
        if (a.underline) span.style.textDecoration = 'underline';
        if (isCur) span.className = 'vt-cursor';
        row.appendChild(span);
      }
      return row;
    }
    render() {
      if (!this.rowEls || this.rowEls.length !== this.rows) {
        this.screenEl.textContent = '';
        this.rowEls = [];
        for (let y = 0; y < this.rows; y++) { const r = document.createElement('div'); this.screenEl.appendChild(r); this.rowEls.push(r); this.dirty.add(y); }
      }
      if (this.lastCursorY !== undefined) this.dirty.add(this.lastCursorY);
      const atBottom = this.el.scrollHeight - this.el.scrollTop - this.el.clientHeight < 40;
      for (const y of this.dirty) {
        if (y < 0 || y >= this.rows) continue;
        const showCur = this.cursorVisible && y === this.y;
        const fresh = this.renderLine(this.buf[y], showCur ? Math.min(this.x, this.cols - 1) : -1);
        this.rowEls[y].replaceWith(fresh); this.rowEls[y] = fresh;
      }
      this.dirty.clear();
      this.lastCursorY = this.y;
      if (atBottom) this.el.scrollTop = this.el.scrollHeight;
    }

    // ---------- input ----------
    focus() { this.input.focus({ preventScroll: true }); }
    send(s) { this.onData(s); this.el.scrollTop = this.el.scrollHeight; }
    bindKeys() {
      const ti = this.input;
      ti.addEventListener('keydown', (e) => {
        if (e.isComposing) return;
        // Copy: Ctrl+Shift+C, or Ctrl+C while text is selected. Paste stays with the browser.
        const sel = String(window.getSelection());
        if (e.ctrlKey && !e.altKey && (e.key === 'C' || (e.key === 'c' && sel))) {
          e.preventDefault();
          if (sel && navigator.clipboard) { navigator.clipboard.writeText(sel).catch(() => {}); window.getSelection().removeAllRanges(); }
          return;
        }
        if ((e.ctrlKey && e.shiftKey && e.key === 'V') || (e.ctrlKey && e.key === 'v') || (e.metaKey && (e.key === 'c' || e.key === 'v'))) return;
        const cur = (c) => (this.appCursor ? `\x1bO${c}` : `\x1b[${c}`);
        const map = {
          Enter: '\r', Backspace: e.ctrlKey ? '\x08' : '\x7f', Tab: e.shiftKey ? '\x1b[Z' : '\t', Escape: '\x1b',
          ArrowUp: cur('A'), ArrowDown: cur('B'), ArrowRight: cur('C'), ArrowLeft: cur('D'),
          Home: cur('H'), End: cur('F'), PageUp: '\x1b[5~', PageDown: '\x1b[6~', Delete: '\x1b[3~', Insert: '\x1b[2~',
          F1: '\x1bOP', F2: '\x1bOQ', F3: '\x1bOR', F4: '\x1bOS', F5: '\x1b[15~', F6: '\x1b[17~', F7: '\x1b[18~', F8: '\x1b[19~', F9: '\x1b[20~', F10: '\x1b[21~', F11: '\x1b[23~', F12: '\x1b[24~',
        };
        let out = null;
        if (e.ctrlKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) out = `\x1b[1;5${e.key === 'ArrowLeft' ? 'D' : 'C'}`;
        else if (map[e.key] !== undefined) out = map[e.key];
        else if (e.ctrlKey && !e.altKey && e.key.length === 1) {
          const k = e.key.toUpperCase().charCodeAt(0);
          if (k >= 64 && k <= 95) out = String.fromCharCode(k - 64);
          else if (e.key === ' ') out = '\x00';
          else if (e.key === '/') out = '\x1f';
        } else if (e.altKey && e.key.length === 1) out = `\x1b${e.key}`;
        else if (e.key.length === 1 && !e.metaKey) out = e.key;
        if (out !== null) { e.preventDefault(); this.send(out); ti.value = ''; }
      });
      ti.addEventListener('input', (e) => { // IME / mobile keyboards
        if (e.isComposing) return;
        if (ti.value) { this.send(ti.value); ti.value = ''; }
      });
      ti.addEventListener('compositionend', () => { if (ti.value) { this.send(ti.value); ti.value = ''; } });
      ti.addEventListener('paste', (e) => {
        e.preventDefault();
        const text = (e.clipboardData.getData('text') || '').replace(/\r?\n/g, '\r');
        if (text) this.send(this.bracketed ? `\x1b[200~${text}\x1b[201~` : text);
      });
      this.el.addEventListener('focus', () => this.focus());
      ti.addEventListener('focus', () => this.el.classList.add('vt-focus'));
      ti.addEventListener('blur', () => this.el.classList.remove('vt-focus'));
    }
  }
  window.VTerminal = Terminal;
})();
