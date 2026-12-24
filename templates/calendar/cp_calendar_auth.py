# Radicale login for the control panel. cp-web has checked the mailbox password already and signs in with the
# secret, which other local users cannot read; without it nobody can reach a calendar on the local port.
import hmac

from radicale.auth import BaseAuth


class Auth(BaseAuth):
    def __init__(self, configuration):
        super().__init__(configuration)
        with open("/var/lib/cp-calendar/secret", encoding="ascii") as f:
            self._secret = f.read().strip()

    def login(self, login, password):
        ok = len(self._secret) >= 32 and hmac.compare_digest(password.encode("utf-8", "replace"), self._secret.encode("ascii"))
        return login if ok else ""
