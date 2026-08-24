#!/usr/bin/env python3
"""Lockdown-safe ADB transport for the RealOmni ReDroid pilot.

Android's always-on VPN lockdown drops newly established TCP sessions to adbd,
which makes the published Docker port unusable after a container restart. Android
does not police container loopback, so this bridge accepts a local TCP connection
and pipes it to adbd through `docker exec`, which needs no network path at all.

Security: the listener binds to 127.0.0.1 only. ADB itself is unauthenticated, so
remote access must continue to come through the existing SSH tunnel, never through
a public interface.
"""

from __future__ import annotations

import os
import socket
import subprocess
import sys
import threading

CONTAINER = os.environ.get("OMNI_CONTAINER", "omni-device-1")
LISTEN_HOST = "127.0.0.1"
LISTEN_PORT = int(os.environ.get("OMNI_BRIDGE_PORT", "5556"))
ADBD_HOST = os.environ.get("OMNI_ADBD_HOST", "127.0.0.1")
ADBD_PORT = os.environ.get("OMNI_ADBD_PORT", "5555")
BUFFER = 65536

_counter_lock = threading.Lock()
_sessions = 0


def log(message: str) -> None:
    print(message, flush=True)


def next_session_id() -> int:
    global _sessions
    with _counter_lock:
        _sessions += 1
        return _sessions


def pump_socket_to_process(conn: socket.socket, process: subprocess.Popen) -> None:
    try:
        while True:
            data = conn.recv(BUFFER)
            if not data:
                break
            process.stdin.write(data)
            process.stdin.flush()
    except (OSError, ValueError):
        pass
    finally:
        try:
            process.stdin.close()
        except OSError:
            pass


def pump_process_to_socket(conn: socket.socket, process: subprocess.Popen) -> None:
    try:
        while True:
            data = process.stdout.read(1)
            if not data:
                break
            buffered = data + _drain(process)
            conn.sendall(buffered)
    except (OSError, ValueError):
        pass
    finally:
        try:
            conn.shutdown(socket.SHUT_WR)
        except OSError:
            pass


def _drain(process: subprocess.Popen) -> bytes:
    """Read whatever else is already available without blocking the stream."""
    extra = b""
    stream = process.stdout
    while True:
        try:
            chunk = stream.read1(BUFFER)  # type: ignore[attr-defined]
        except (AttributeError, OSError, ValueError):
            return extra
        if not chunk:
            return extra
        extra += chunk
        if len(extra) >= BUFFER:
            return extra


def handle(conn: socket.socket) -> None:
    session = next_session_id()
    command = [
        "docker", "exec", "-i", CONTAINER,
        "nc", ADBD_HOST, ADBD_PORT,
    ]
    try:
        process = subprocess.Popen(
            command,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            bufsize=0,
        )
    except OSError as error:
        log(f"session={session} state=spawn-failed reason={type(error).__name__}")
        conn.close()
        return

    log(f"session={session} state=open container={CONTAINER}")
    conn.settimeout(None)
    upstream = threading.Thread(target=pump_socket_to_process, args=(conn, process), daemon=True)
    downstream = threading.Thread(target=pump_process_to_socket, args=(conn, process), daemon=True)
    upstream.start()
    downstream.start()
    upstream.join()
    downstream.join()

    try:
        process.terminate()
        process.wait(timeout=5)
    except (OSError, subprocess.TimeoutExpired):
        try:
            process.kill()
        except OSError:
            pass
    conn.close()
    log(f"session={session} state=closed")


def main() -> int:
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.bind((LISTEN_HOST, LISTEN_PORT))
    listener.listen(8)
    log(f"listening={LISTEN_HOST}:{LISTEN_PORT} target={CONTAINER}:{ADBD_HOST}:{ADBD_PORT}")

    try:
        while True:
            conn, _ = listener.accept()
            conn.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            threading.Thread(target=handle, args=(conn,), daemon=True).start()
    except KeyboardInterrupt:
        return 0
    finally:
        listener.close()


if __name__ == "__main__":
    sys.exit(main())
