"""Starts a hosting account's Python WSGI application (as the account).

usage: python pyapp.py STARTUP_FILE CALLABLE
The panel's systemd socket unit passes the listening socket as file descriptor 3. Gunicorn serves the
application when it is installed in the virtual environment; otherwise a small threaded server does.
"""
import importlib.util
import os
import socket
import sys

startup, entry = os.path.abspath(sys.argv[1]), sys.argv[2]
sys.path[0] = os.path.dirname(startup)
sys.path.insert(0, os.getcwd())
for k in ('LISTEN_FDS', 'LISTEN_PID', 'LISTEN_FDNAMES'):
    os.environ.pop(k, None)
base = os.environ.get('CP_BASE_URI', '').rstrip('/')


def load():
    spec = importlib.util.spec_from_file_location(os.path.splitext(os.path.basename(startup))[0], startup)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    app = getattr(mod, entry)

    def wrapped(environ, start_response):
        # Behind the web server: take the visitor's address and scheme from its headers.
        environ['REMOTE_ADDR'] = environ.get('HTTP_X_REAL_IP', '')
        if environ.get('HTTP_X_FORWARDED_PROTO') == 'https':
            environ['wsgi.url_scheme'] = 'https'
        path = environ.get('PATH_INFO', '')
        if base and (path == base or path.startswith(base + '/')):
            environ['SCRIPT_NAME'], environ['PATH_INFO'] = base, path[len(base):]
        return app(environ, start_response)
    return wrapped


def with_gunicorn():
    from gunicorn.app.base import BaseApplication

    class App(BaseApplication):
        def load_config(self):
            self.cfg.set('bind', 'fd://3')
            self.cfg.set('workers', 2)
            self.cfg.set('threads', 4)
            self.cfg.set('timeout', 300)
            self.cfg.set('worker_tmp_dir', '/dev/shm')

        def load(self):
            return load()
    App().run()


def simple():
    from socketserver import ThreadingMixIn
    from wsgiref.simple_server import WSGIRequestHandler, WSGIServer

    class Server(ThreadingMixIn, WSGIServer):
        daemon_threads = True

        def get_request(self):
            conn, _ = self.socket.accept()
            return conn, ('127.0.0.1', 0)

    class Handler(WSGIRequestHandler):
        def log_message(self, fmt, *args):
            print(self.headers.get('X-Real-IP', '-') if hasattr(self, 'headers') else '-', fmt % args, flush=True)

    app = load()
    srv = Server(('localhost', 0), Handler, bind_and_activate=False)
    srv.socket.close()
    srv.socket = socket.socket(fileno=3)
    srv.server_name, srv.server_port = 'localhost', 80
    srv.setup_environ()
    srv.set_app(app)
    srv.serve_forever()


try:
    import gunicorn  # noqa: F401
except ImportError:
    simple()
else:
    sys.argv = ['gunicorn']
    with_gunicorn()
