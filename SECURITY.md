# Security policy

control-pannel manages servers as root, so security reports matter a great deal to us.

## Reporting a vulnerability

Please **do not** open a public issue, pull request or discussion for a security problem.

Report it privately with GitHub's **Report a vulnerability** button on the repository's **Security** tab (private vulnerability reporting). Please include:

- what the problem is and which part of the panel it affects (admin panel, hosting panel, agent, installer)
- steps to reproduce it, ideally in the development container (`scripts/dev-vm.sh`)
- what an attacker could do with it, and which account level they need (none, hosting account, reseller, root)

We will acknowledge your report, keep you updated while we work on a fix, and credit you when the fix is released if you would like that.

## Supported versions

The project is in early development. Only the latest commit on `main` receives security fixes.

## Scope

Examples of what we want to hear about:

- escaping an account's home folder, or one account reading or changing another account's files, mail or databases
- getting root through the agent (`cpd`) or the helpers that `install.sh` installs
- bypassing login, CSRF protection, brute-force limits or session checks
- injection into generated nginx, Apache, BIND, Postfix, Dovecot or Sieve config

Problems in third-party software that the installer sets up (nginx, MySQL, Roundcube and so on) should be reported to those projects, unless the way control-pannel configures them is what causes the problem.
