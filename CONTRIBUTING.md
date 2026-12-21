# Contributing to control-pannel

Thanks for your interest in helping. This guide explains how to set up a development environment, what we expect from a change, and how to send it.

## Ways to help

- Pick an issue labelled **good first issue** or **help wanted**. The starter list is in [docs/good-first-issues.md](docs/good-first-issues.md).
- Report a bug or suggest a feature with the issue templates.
- Improve the docs: setup steps, screenshots, explanations of how a feature works.
- Test the installer on a fresh server and tell us what broke.

Before you start on something big, open an issue first so we can agree on the approach.

## Development setup

You need Linux (or WSL2) with Docker, Git and Node.js 22.13 or newer.

```bash
git clone https://github.com/<your-username>/control-pannel.git
cd control-pannel
CP_ROOT_PASSWORD='pick-a-dev-password' scripts/dev-vm.sh up
```

This builds an Ubuntu 24.04 container with systemd, copies the code in and runs `install.sh`. Open https://127.0.0.1:12087 (admin) or https://127.0.0.1:12083 (hosting) and log in as `root`.

After you change code, copy it in and reinstall:

```bash
scripts/dev-vm.sh install
```

Never run `install.sh` on your own desktop or on a server you care about. It changes system configuration as root.

## Project rules

These keep the panel small and safe. Please follow them in every change.

1. **No npm dependencies.** Use Node.js built-in modules only (`node:http`, `node:crypto`, `node:sqlite`, and so on). The frontend is vanilla JavaScript.
2. **The web service never runs as root.** Anything privileged goes through a named operation in `agent/ops/`, called over the agent socket.
3. **Validate every input** in the agent with the schemas in `shared/validate.js`. Never trust values from the browser.
4. **Never build shell strings.** Run programs with `execFile` and an argument array (see `shared/exec.js`).
5. **Account file operations run as the account**, through `agent/helper/userop.js`, and paths must stay inside the account's home after resolving symlinks.
6. **Test config before applying it.** For nginx, Apache, BIND, Postfix and so on, write the new config, check it with the service's own checker, and roll back on failure.
7. **Keep the audit log useful.** `cpd` audits every operation that isn't marked `read: true`, so mark read-only operations with `read: true`, and give secret arguments names that `redact()` in `agent/cpd.js` hides (containing `pass`, `secret`, `token` or `key`).
8. Keep the style of the surrounding code: `'use strict'`, small functions, short comments that explain *why*.

## Before you open a pull request

- Run the syntax checks:

  ```bash
  for f in $(git ls-files '*.js'); do node --check "$f" || exit 1; done
  bash -n install.sh uninstall.sh scripts/*.sh
  ```

- Try your change in the development container, in both panels if it touches shared code.
- Update the docs if you changed behaviour, options or setup steps.
- Don't commit secrets, real domain names, real IP addresses or customer data. Use `example.com` and the documentation IP ranges (`192.0.2.0/24`, `203.0.113.0/24`).

## Sending a change

1. Fork the repository and create a branch from `main`, for example `fix/ftp-quota-display`.
2. Make focused commits with clear messages that say what changed and why.
3. Open a pull request and fill in the template. Link the issue it closes.
4. A maintainer will review it. Please be patient and ready to make changes.

## Security issues

Please don't report security problems in public issues or pull requests. Follow [SECURITY.md](SECURITY.md) instead.

## Code of Conduct

By taking part in this project you agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md).
