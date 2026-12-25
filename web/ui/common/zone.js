'use strict';
// DNS record editor shared by the hosting panel's Zone Editor and the admin panel's DNS Zone Manager.
(function () {
  const { $, esc, html, rpc, icon } = CP;
  const HELP = {
    A: ['IPv4 Address', '203.0.113.10'], AAAA: ['IPv6 Address', '2001:db8::10'], CNAME: ['Record (target host)', 'example.com'],
    MX: ['Priority and Destination', '10 mail.example.com'], TXT: ['Record (text)', 'v=spf1 +a +mx ~all'],
    SRV: ['Priority Weight Port Target', '10 5 5060 sip.example.com'], CAA: ['Flag Tag "Value"', '0 issue "letsencrypt.org"'], NS: ['Nameserver', 'ns1.example.com'],
  };
  function recordDialog(zone, types, rec, save) {
    const body = html(`<form>
      <label class="f"><span>Name</span><div class="input-group"><input type="text" name="name" class="mono" value="${esc(rec ? rec.name : '')}" placeholder="@ or www"><span class="addon mono">.${esc(zone)}.</span></div>
        <span class="f-help">Use @ for ${esc(zone)} itself.</span></label>
      <label class="f"><span>TTL</span><input type="number" name="ttl" min="60" max="604800" value="${rec ? rec.ttl : ''}" placeholder="Server default"></label>
      <label class="f"><span>Type</span><select name="type">${types.map((t) => `<option ${rec && rec.type === t ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
      <label class="f"><span class="vl"></span><input type="text" name="value" class="mono"></label></form>`);
    const val = $('[name=value]', body);
    val.value = !rec ? '' : rec.type === 'TXT' || rec.type === 'CAA' ? rec.value : rec.value.replace(/\.$/, ''); // show hosts without the final dot
    const sync = () => { const h = HELP[$('[name=type]', body).value]; $('.vl', body).textContent = h[0]; val.placeholder = h[1]; };
    $('[name=type]', body).onchange = sync; sync();
    return CP.modal({ title: rec ? 'Edit Record' : 'Add Record', body, buttons: [{ label: 'Cancel', value: false }, { label: rec ? 'Save Record' : 'Add Record', cls: 'primary', action: async (b) => {
      const v = CP.formData(b); await save({ zone, name: v.name.trim() || '@', ttl: Number(v.ttl) || undefined, type: v.type, value: v.value });
    } }] });
  }
  // DNSSEC: on, off, and the record to enter at the registrar.
  async function dnssec(zone, op) {
    const body = html('<div><div class="loading"><span class="spinner"></span></div></div>');
    const draw = async () => {
      let s; try { s = await rpc(op, { zone }); } catch (e) { body.innerHTML = `<div class="alert err">${esc(e.message)}</div>`; return; } body.innerHTML = '';
      const go = (what, done) => async (e) => { try { await CP.busy(e.currentTarget, () => rpc(op + what, { zone })); CP.toast(done); await draw(); } catch (er) { CP.fail(er); } };
      if (!s.enabled) { body.append(html(`<p>DNSSEC signs the DNS answers for <b>${esc(zone)}</b>, so nobody can fake them. After switching it on, you enter one record at the company where the domain is registered.</p><p class="small muted">Only use it when this server is the domain's nameserver.</p>`.replace(/^(.*)$/s, '<div>$1</div>')), CP.actions([{ label: 'Switch On', cls: 'primary', onClick: go('On', 'DNSSEC is on') }])); return; }
      const say = { ok: ['ok', 'DNSSEC is active: the registrar has the right DS record.'], missing: ['warn', 'One step is left: enter this DS record at the company where the domain is registered.'], wrong: ['err', 'The registrar has a DS record that does not fit. The domain may not work for many visitors. Replace it with this one.'], unknown: ['info', 'The registrar\'s record could not be checked just now.'] }[s.parent];
      body.append(html(`<div class="alert ${say[0]}">${say[1]}</div>`)); for (const k of s.keys) body.append(html(`<dl class="kv"><dt>Key tag</dt><dd class="mono">${k.tag}</dd><dt>Algorithm</dt><dd class="mono">${k.algorithm}${k.algorithm === 13 ? ' (ECDSA P-256 SHA-256)' : ''}</dd><dt>Digest type</dt><dd class="mono">${k.digestType} (SHA-256)</dd><dt>Digest</dt><dd class="mono wrap">${esc(k.digest)}</dd><dt>Public key</dt><dd class="mono small wrap">${esc(k.publicKey)}</dd></dl>`));
      body.append(html('<p class="small muted">To switch DNSSEC off, or before moving to other nameservers, remove the DS record at the registrar first and wait a day.</p>'), CP.actions([{ label: 'Switch Off', cls: 'danger', onClick: go('Off', 'DNSSEC is off') }]));
    };
    draw(); return CP.modal({ title: `DNSSEC: ${zone}`, body, wide: true, buttons: [{ label: 'Close', value: true }] });
  }
  CP.zoneEditor = async (root, { zones, ops, types, admin }) => {
    const quick = async (zone, type) => {
      const ok = await recordDialog(zone, types, { name: '', ttl: '', type, value: type === 'MX' ? '10 ' : '' }, (a) => rpc(ops.add, a));
      if (ok) CP.toast('Record added');
    };
    const zone = CP.parseHash().params.zone;
    if (!zone) {
      root.append(html('<p class="lead">DNS records tell the internet where your websites and email are. Choose a domain to manage its records.</p>'));
      root.append(CP.table({
        search: true, empty: 'There are no DNS zones.',
        columns: [
          { key: 'zone', label: 'Domain', render: (r) => `<b>${esc(r.zone)}</b>${r.account !== undefined ? ` <span class="small muted">${r.account ? esc(r.account) : 'no account'}</span>` : ''}` },
          { key: 'a', label: 'Actions', sort: false, render: (r) => CP.actions([
            { label: '+ A Record', onClick: () => quick(r.zone, 'A') }, { label: '+ CNAME Record', onClick: () => quick(r.zone, 'CNAME') }, { label: '+ MX Record', onClick: () => quick(r.zone, 'MX') },
            ...(ops.sec ? [{ label: 'DNSSEC', onClick: () => dnssec(r.zone, ops.sec) }] : []),
            { label: 'Manage', icon: 'edit', cls: 'primary', onClick: () => CP.go(CP.parseHash().id, { zone: r.zone }) },
          ]) },
        ],
        rows: zones,
      }));
      return;
    }
    const d = await rpc(ops.records, { zone });
    const head = html(`<div class="btn-row"><a class="btn" href="#/${CP.parseHash().id}">${icon('chev')} All Zones</a><button class="btn primary add">${icon('plus')} Add Record</button>
      <span class="muted">Zone <b>${esc(zone)}</b></span></div>`);
    $('.add', head).onclick = () => recordDialog(zone, types, null, (a) => rpc(ops.add, a)).then((ok) => ok && CP.route());
    root.append(head);
    const filters = html(`<div class="choice inline">${['All', 'A', 'AAAA', 'CNAME', 'MX', 'TXT', 'SRV', 'CAA', 'NS'].map((t, i) => `<label><input type="radio" name="ft" value="${t}" ${i ? '' : 'checked'}> ${t}</label>`).join('')}</div>`);
    const t = CP.table({
      search: true,
      columns: [
        { key: 'name', label: 'Name', render: (r) => `<span class="mono">${esc(r.name === '@' ? `${zone}.` : `${r.name}.${zone}.`)}</span>` },
        { key: 'ttl', label: 'TTL' }, { key: 'type', label: 'Type' },
        { key: 'value', label: 'Record', render: (r) => `<span class="mono small wrap">${esc(r.value)}</span>` },
        { key: 'a', label: 'Actions', sort: false, render: (r) => ((r.name === '@' && r.type === 'NS' && !admin) ? '<span class="small muted">Managed by your host</span>' : CP.actions([
          { label: 'Edit', icon: 'edit', onClick: () => recordDialog(zone, types, r, (a) => rpc(ops.edit, { ...a, id: r.id })).then((ok) => ok && CP.route()) },
          { label: 'Delete', icon: 'trash', cls: 'danger', onClick: async () => {
            if (!await CP.confirm('Delete Record', `Delete the ${r.type} record for <b>${esc(r.name)}</b>?`, { label: 'Delete', danger: true })) return;
            try { await rpc(ops.delete, { zone, id: r.id }); CP.route(); } catch (e) { CP.fail(e); }
          } },
        ])) },
      ],
      rows: d.records,
    });
    filters.onchange = () => { const ft = CP.formData(filters).ft; t.update(d.records.filter((r) => ft === 'All' || r.type === ft)); };
    root.append(filters, t);
  };
}());
