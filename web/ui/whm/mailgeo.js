'use strict';
// Admin panel: Filter Incoming Emails by Country and Mailbox Conversion.
(function () {
  const { $, $$, esc, html, rpc } = CP; const srv = CP.srv; const { selectTable, onClick } = CP.kit;
  const CODES = 'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW'.split(' ');
  const names = new Intl.DisplayNames(['en'], { type: 'region' }); const name = (c) => { try { return names.of(c) || c; } catch { return c; } };

  CP.views.mail_country_filter = async (root) => {
    const d = await rpc('mailgeo.get');
    if (!d.installed) root.append(html('<div class="alert warn">The country database is not installed. Install the packages <code>geoip-bin</code> and <code>geoip-database</code> first (<a href="#/distro_packages">Install Distro Packages</a>).</div>'));
    const modes = [['off', 'Off', 'Mail is accepted from every country.'], ['block', 'Refuse the chosen countries', 'All others are accepted.'], ['only', 'Accept only the chosen countries', 'All others are refused.']];
    const f = html('<form></form>');
    f.append(srv.panel('Filter', `<p>The country of the sending mail server counts, not that of the person. Large providers send from many countries. Unknown addresses are always accepted.</p><div class="choice">${modes.map(([id, t, h]) => `<label><input type="radio" name="mode" value="${id}" ${d.mode === id ? 'checked' : ''}><span><b>${t}</b><small>${h}</small></span></label>`).join('')}</div>`),
      srv.panel('Countries', `<input type="search" class="find" placeholder="Find a country" aria-label="Find a country"><div class="priv-grid">${CODES.map((c) => [c, name(c)]).sort((a, b) => a[1].localeCompare(b[1])).map(([c, n]) => `<label class="check"><input type="checkbox" data-c="${c}" ${d.countries.includes(c) ? 'checked' : ''}> ${esc(n)}</label>`).join('')}</div>`),
      srv.panel('Always accepted', `<label class="f"><span>IP addresses or ranges, one per line</span><textarea name="trusted" rows="4" class="mono" spellcheck="false">${esc(d.trusted.join('\n'))}</textarea></label><div class="btn-row"><button class="btn primary" type="submit">Save</button></div>`));
    $('.find', f).addEventListener('input', (e) => { const q = e.target.value.trim().toLowerCase(); for (const l of $$('.priv-grid label', f)) l.hidden = !l.textContent.toLowerCase().includes(q); });
    srv.submit(f, (x) => rpc('mailgeo.set', { mode: x.mode, countries: $$('[data-c]:checked', f).map((i) => i.dataset.c), trusted: srv.lines(x.trusted) }), () => { CP.toast('Saved'); CP.route(); });
    const t = html('<form><div class="btn-row"><input type="text" name="ip" aria-label="IP address" placeholder="192.0.2.1"><button class="btn" type="submit">Look Up</button><b class="r"></b></div></form>');
    srv.submit(t, (x) => rpc('mailgeo.lookup', { ip: x.ip.trim() }), (r) => { $('.r', t).textContent = r.country ? name(r.country) : 'Unknown'; });
    root.append(f, srv.panel('Country of an address', t), srv.tablePanel('Refused in the last 30 days', { empty: 'Nothing was refused.', rows: d.hits, columns: [{ key: 'country', label: 'Country', render: (h) => esc(name(h.country)) }, { key: 'n', label: 'Recipients refused' }] }));
  };

  CP.views.mailbox_conversion = async (root) => {
    const d = await rpc('mailfmt.list'); const F = { maildir: 'Maildir', mdbox: 'mdbox' };
    root.append(html('<p class="lead">Maildir stores each message in its own file. mdbox puts many messages in one file: it needs far fewer files (inodes) and is faster for large mailboxes. Mail keeps arriving during a conversion; open mail programs reconnect once.</p>'));
    if (d.now) { root.append(html(`<div class="alert info"><span class="spinner"></span> Converting to ${F[d.now.format]}: ${d.now.done} of ${d.now.total} done.</div>`)); setTimeout(() => { if (location.hash.includes('mailbox_conversion')) CP.route(); }, 3000); }
    const p = srv.panel('Mailboxes'); let t;
    const go = (format) => async () => { const addresses = t.need(); if (!await CP.confirm('Convert mailboxes', `Convert ${addresses.length} mailbox(es) to ${F[format]}? Make a backup first if you have none.`, { label: 'Convert' })) return; await rpc('mailfmt.convert', { addresses, format }); CP.route(); };
    t = selectTable({ rows: d.boxes, key: 'address', empty: 'There are no mailboxes.', columns: [{ key: 'address', label: 'Mailbox' }, { key: 'account', label: 'Account' }, { key: 'format', label: 'Format', render: (b) => F[b.format] }],
      tools: d.now ? null : (() => { const x = html('<span></span>'); x.append(onClick(html('<button type="button" class="btn sm">Convert to mdbox</button>'), go('mdbox')), ' ', onClick(html('<button type="button" class="btn sm">Convert to Maildir</button>'), go('maildir'))); return x; })() });
    $('.pb', p).append(t); $('.pb', p).classList.add('flush');
    root.append(p, srv.tablePanel('Results', { empty: 'No mailbox has been converted.', rows: d.log, columns: [{ key: 'time', label: 'Date', render: (l) => esc(CP.date(l.time)) }, { key: 'address', label: 'Mailbox' }, { key: 'format', label: 'To', render: (l) => F[l.format] }, { key: 'ok', label: 'Result', render: (l) => `<span class="badge ${l.ok ? 'ok' : 'err'}">${l.ok ? 'Done' : 'Failed'}</span> ${esc(l.detail)}` }] }));
  };
}());
