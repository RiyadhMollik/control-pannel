# Good first issues

Starter tasks for new contributors. Each one comes from a real gap in the code today. The maintainer will open these as GitHub issues; until then, comment on the pull request or open an issue saying which one you'd like to take.

## 1. Fix the Node.js version and scripts in `package.json`

**Labels:** good first issue

`package.json` says `"engines": { "node": ">=18" }`, but the new panel uses the built-in `node:sqlite` module (`shared/store.js`), which needs Node.js 22.13 or newer, and `install.sh` checks for 22.13+. The only script is `start`, which runs the legacy single-user panel (`server.js`).

**Done when:** `engines` says `>=22.13`, and there are clearly named scripts, for example `start:legacy`, `check` (syntax check, see issue 3) and `test` (see issue 2). The README is updated to match.

## 2. Add unit tests for `shared/validate.js`

**Labels:** good first issue, tests

The project has no automated tests. `shared/validate.js` is pure input validation (`str`, `int`, `bool`, `oneOf`, `arr`, `obj`, `optional`, `map`, `password`) used by every agent operation, so it is the best place to start.

**Done when:** a `test/validate.test.js` file uses the built-in `node:test` and `node:assert` (no npm packages) to cover valid input, too-short and too-long strings, regex mismatches, unknown object keys, and the error path in the `ValidationError`. `node --test` runs it.

## 3. Add unit tests for `shared/totp.js`

**Labels:** good first issue, tests

`shared/totp.js` implements base32 and TOTP codes for the planned two-factor login. It has no tests.

**Done when:** tests check `base32Encode` / `base32Decode` round trips, check `code()` against the published test vectors in RFC 6238 (SHA-1), and check that `verify()` accepts the current code and rejects a wrong one. Use `node:test` only.

## 4. Add a GitHub Actions workflow for basic checks

**Labels:** good first issue, ci

Nothing checks pull requests automatically.

**Done when:** `.github/workflows/ci.yml` runs on pull requests and pushes to `main`, on Node.js 22 and 24, and runs `node --check` on every `.js` file, `bash -n` plus `shellcheck` on `install.sh`, `uninstall.sh` and `scripts/*.sh`, and `node --test` once tests exist. Fix or explicitly ignore any `shellcheck` warnings it finds.

## 5. Stop the legacy panel and the hosting panel fighting over port 2083

**Labels:** good first issue, bug

The legacy single-user panel (`lib/config.js`) defaults to `127.0.0.1:2083`, and the new hosting panel (`web/server.js`) also listens on port 2083 (on `0.0.0.0`). If both run on one machine, one of them fails to start.

**Done when:** the legacy panel uses a different default port (for example 2082) or refuses to start with a clear message when the port is taken, and `docs/legacy-panel.md` is updated.

## 6. Add screenshots to the README

**Labels:** good first issue, docs

The README has no screenshots, so visitors can't see what the panel looks like.

**Done when:** a `docs/screenshots/` folder has a few images taken from the development container (admin home, account list, hosting panel home, File Manager, Zone Editor) using `example.com` test accounts only, and the README shows two or three of them.

## 7. Give the File Manager's icon-only buttons accessible names

**Labels:** good first issue, accessibility

In `web/ui/cpanel/files.js` (around lines 22 and 23) the Home and Up buttons show only an icon and have a `title` but no `aria-label`, so screen readers may not announce them. Other icon buttons, for example in `web/ui/cpanel/email.js`, already use `aria-label`.

**Done when:** every icon-only button in `web/ui/` has an `aria-label`, and a quick keyboard-only check of the File Manager works.

## 8. Build the read-only "Server Time" tool in the admin panel

**Labels:** help wanted, phase 6

`shared/features.js` lists `server_time` as a phase 6 tool, so today it shows "not available yet". A read-only first version is a good way to learn how a tool goes from the UI through the agent.

**Done when:** a new read-only agent operation (`read: true`) returns the server's time, time zone and whether NTP is synchronised (from `timedatectl show`, run with `execFile`), the admin panel shows it, and the feature's phase is updated. Changing the time zone can be a follow-up issue.
