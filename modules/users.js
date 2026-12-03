'use strict';
const fs = require('fs');
const auth = require('../lib/auth');
const { httpError } = require('../lib/safePath');

module.exports = {
  routes: [
    // ----- admin: manage panel users -----
    ['GET', '/api/users/list', () => ({ users: auth.users().map(auth.publicUser), sections: auth.SECTIONS })],
    ['POST', '/api/users/create', ({ body }) => ({ user: auth.publicUser(auth.createUser(body)) })],
    ['POST', '/api/users/update', ({ body, session }) => {
      const patch = {};
      if (body.password) patch.password = body.password;
      if (body.role !== undefined) patch.role = body.role;
      if (body.sections !== undefined) patch.sections = body.sections;
      if (body.username === session.username) patch.keepSession = session.id;
      return { user: auth.publicUser(auth.updateUser(body.username, patch)) };
    }],
    ['POST', '/api/users/delete', ({ body, session }) => {
      if (body.username === session.username) throw httpError(400, 'You cannot delete your own account');
      auth.deleteUser(body.username); return { ok: true };
    }],
    ['GET', '/api/users/audit', ({ query }) => {
      let lines = [];
      try { lines = fs.readFileSync(auth.AUDIT, 'utf8').trim().split('\n').filter(Boolean); } catch { /* none yet */ }
      const n = Math.min(Number(query.lines) || 300, 5000);
      return {
        entries: lines.slice(-n).reverse().map((l) => { const [time, user, action, detail] = l.split('\t'); return { time, user, action, detail }; })
          .filter((e) => !query.user || e.user === query.user),
      };
    }],
    // ----- any logged-in user: own account -----
    ['POST', '/api/account/password', ({ body, session }) => {
      if (!auth.verifyPassword(body.current, session.user.passwordHash)) throw httpError(400, 'Current password is wrong');
      auth.updateUser(session.username, { password: body.password, keepSession: session.id });
      return { ok: true };
    }],
  ],
};
