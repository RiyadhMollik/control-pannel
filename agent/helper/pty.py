#!/usr/bin/env python3
"""Runs one command on a new pseudo-terminal, AS THE USER THAT STARTED IT.

usage: pty.py COLS ROWS COMMAND [ARGS...]
stdin:  frames of  type (1 byte) + length (4 bytes, big endian) + payload
        type 0 = bytes typed by the user, type 1 = new size (2 x uint16: cols, rows)
stdout: raw terminal output
End of stdin ends the session; the caller's systemd unit then kills whatever is left.
"""
import fcntl
import os
import pty
import select
import signal
import struct
import sys
import termios

MAX_FRAME = 1 << 20


def set_size(fd, cols, rows):
    cols = max(2, min(cols, 500))
    rows = max(2, min(rows, 200))
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))


def main():
    cols, rows, cmd = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3:]
    pid, fd = pty.fork()
    if pid == 0:
        set_size(0, cols, rows)
        signal.signal(signal.SIGPIPE, signal.SIG_DFL)
        os.execvp(cmd[0], cmd)
    os.set_blocking(fd, False)
    inbuf, pending = b'', b''
    while True:
        # While typed data is still waiting to be read by the program, stop reading more of it.
        readers = [fd] + ([0] if len(pending) < MAX_FRAME else [])
        r, w, _ = select.select(readers, [fd] if pending else [], [])
        if fd in r:
            try:
                data = os.read(fd, 65536)
            except BlockingIOError:
                data = None
            except OSError:
                data = b''
            if data == b'':
                break
            while data:
                data = data[os.write(1, data):]
        if 0 in r:
            data = os.read(0, 65536)
            if not data:
                os.killpg(pid, signal.SIGHUP)
                break
            inbuf += data
            while len(inbuf) >= 5:
                kind, size = inbuf[0], int.from_bytes(inbuf[1:5], 'big')
                if size > MAX_FRAME:
                    return 2
                if len(inbuf) < 5 + size:
                    break
                body, inbuf = inbuf[5:5 + size], inbuf[5 + size:]
                if kind == 0:
                    pending += body
                elif kind == 1 and size == 4:
                    set_size(fd, *struct.unpack('>HH', body))
        if pending and fd in w:
            try:
                pending = pending[os.write(fd, pending[:4096]):]
            except BlockingIOError:
                pass
            except OSError:
                break
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (BrokenPipeError, ProcessLookupError):
        sys.exit(0)
