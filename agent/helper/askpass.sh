#!/bin/sh
# SSH_ASKPASS program for secop.js: hands ssh-keygen the passphrase from the environment, which only the
# same user can read (a command-line argument would be visible to every account on the server).
printf '%s\n' "$CP_KEY_PASS"
