'use strict';
(() => {
  const { esc, date, api, $, $$, modal, toast, busy, fail } = CP;
  const LABELS = { files: 'File Manager', databases: 'MySQL Databases', apps: 'Applications', websites: 'Domains, nginx & SSL', cron: 'Cron Jobs', processes: 'Processes', backups: 'Backups', logs: 'Logs' };

  function form(sections, u = {}) {
    const editing = !!u.username;
    return `<form class="form" id="u-form">
      <div class="cols">
        <label>Username <input name="username" required pattern="[a-z][a-z0-9_.\\-]{1,31}" value="${esc(u.username || '')}" ${editing ? 'readonly' : ''} autocomplete="off"></label>
        <label>Role <select name="role"><option value="user">User (chosen sections)</option><option value="admin" ${u.role === 'admin' ? 'selected' : ''}>Admin (everything)</option></select></label>
      </div>
      <label>${editing ? 'New password <small>leave blank to keep</small>' : 'Password <small>8+ characters</small>'}<input name="password" type="password" ${editing ? '' : 'required'} minlength="8" autocomplete="new-password"></label>
      <fieldset class="sections" id="u-sections"><legend>Sections this user can open</legend>
        ${sections.map((s) => `<label class="row"><input type="checkbox" name="sec" value="${s}" ${(u.sections || []).includes(s) ? 'checked' : ''}> ${esc(LABELS[s] || s)}</label>`).join('')}
        <p class="muted small">The terminal and user management are admin-only. Note: everyone acts as the same Linux user, so a user who can edit files or apps can, in principle, run code on the server. Give access only to people you trust.</p>
      </fieldset>
      <div class="modal-foot"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">${editing ? 'Save' : 'Create user'}</button></div>
    </form>`;
  }
  function bind(body, onSubmit) {
    const f = $('#u-form', body);
    const sync = () => $('#u-sections', body).classList.toggle('hidden', f.role.value === 'admin');
    f.role.onchange = sync; sync();
    f.onsubmit = (e) => {
      e.preventDefault();
      const v = { username: f.username.value, role: f.role.value, sections: $$('input[name=sec]:checked', body).map((c) => c.value) };
      if (f.password.value) v.password = f.password.value;
      busy(e.submitter, () => onSubmit(v));
    };
  }

  CP.views.users = async (el) => {
    const [{ users, sections }, audit] = await Promise.all([api('/api/users/list'), api('/api/users/audit?lines=200')]);
    el.innerHTML = `
      <div class="card"><h2>Panel users <span class="badge">${users.length}</span><span class="spacer"></span><button class="btn primary" id="u-new">+ Add user</button></h2>
        <div class="table-wrap"><table><thead><tr><th>User</th><th>Role</th><th>Access</th><th>Last login</th><th></th></tr></thead><tbody>
        ${users.map((u) => `<tr><td><b>${esc(u.username)}</b>${u.username === CP.me.username ? ' <span class="badge">you</span>' : ''}</td>
          <td>${u.role === 'admin' ? '<span class="badge amber">admin</span>' : '<span class="badge">user</span>'}</td>
          <td>${u.role === 'admin' ? '<span class="muted">everything</span>' : (u.sections.map((s) => `<span class="badge blue">${esc(LABELS[s] || s)}</span>`).join(' ') || '<span class="muted">dashboard only</span>')}</td>
          <td class="muted">${u.lastLogin ? date(u.lastLogin) : 'never'}</td>
          <td class="actions"><button class="btn sm" data-edit="${esc(u.username)}">Edit</button>${u.username === CP.me.username ? '' : ` <button class="btn sm danger" data-del="${esc(u.username)}">Delete</button>`}</td></tr>`).join('')}
        </tbody></table></div>
      </div>
      <div class="card"><h2>Audit log <span class="muted small">latest 200 actions</span><span class="spacer"></span><a class="btn sm" href="#/logs/panel%3Aaudit">Open in log viewer</a></h2>
        <div class="table-wrap"><table><thead><tr><th>Time</th><th>User</th><th>Action</th><th>Details</th></tr></thead><tbody>
        ${audit.entries.length ? audit.entries.map((a) => `<tr><td class="muted nowrap">${esc(new Date(a.time).toLocaleString())}</td><td>${esc(a.user)}</td><td class="mono">${esc(a.action)}</td><td class="mono cmd" title="${esc(a.detail)}">${esc(a.detail)}</td></tr>`).join('') : '<tr><td colspan="4" class="muted">Nothing yet.</td></tr>'}
        </tbody></table></div>
      </div>`;

    $('#u-new').onclick = () => bind(modal.open('Add user', form(sections)), async (v) => { await api('/api/users/create', v); modal.close(); toast(`User ${v.username} created`); CP.route(); });
    el.addEventListener('click', async (e) => {
      const t = e.target.closest('[data-edit],[data-del]'); if (!t) return;
      try {
        if (t.dataset.edit) {
          const u = users.find((x) => x.username === t.dataset.edit);
          bind(modal.open(`Edit ${u.username}`, form(sections, u)), async (v) => { await api('/api/users/update', v); modal.close(); toast('Saved. The user is signed out of other sessions.'); CP.route(); });
        } else if (await CP.confirm('Delete user', `Delete panel user <b>${esc(t.dataset.del)}</b>? Their sessions end immediately.`, { ok: 'Delete' })) {
          await api('/api/users/delete', { username: t.dataset.del }); toast('User deleted'); CP.route();
        }
      } catch (err) { fail(err); }
    });
  };

  // Change own password (any user), opened from the top bar.
  CP.accountDialog = () => {
    const body = modal.open(`Account: ${CP.me.username}`, `<form class="form" id="acc-form">
      <label>Current password <input type="password" name="current" required autocomplete="current-password"></label>
      <label>New password <input type="password" name="password" required minlength="8" autocomplete="new-password"></label>
      <label>Repeat new password <input type="password" name="password2" required minlength="8" autocomplete="new-password"></label>
      <div class="modal-foot"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Change password</button></div></form>`);
    $('#acc-form', body).onsubmit = (e) => {
      e.preventDefault(); const f = e.target;
      if (f.password.value !== f.password2.value) return fail(new Error('New passwords do not match'));
      busy(e.submitter, async () => { await api('/api/account/password', { current: f.current.value, password: f.password.value }); modal.close(); toast('Password changed'); });
    };
  };
})();
