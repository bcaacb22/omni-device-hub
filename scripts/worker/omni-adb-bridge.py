#!/usr/bin/env python3
"""Lockdown-safe ADB transport for the RealOmni ReDroid pilot.

Android's always-on VPN lockdown drops newly established TCP sessions to adbd,
which makes the published Docker port unusable after a container restart. Android
does not police container loopback, so this bridge accepts a local TCP connection
and pipes it to adbd through `docker exec`, which needs no network path at all.

Security: the listener binds to 127.0.0.1 only. ADB itself is unauthenticated, so
remote access must continue to come through the existing SSH tunnel, never through
a public interface.

This bridge also keeps the host adb server registered against its own port. `adb
connect` registrations live in the adb server process, not in any config file, so
anything that restarts that server -- a deploy, a crash, a manual `adb kill-server`
-- silently drops every vessel from `adb devices` while this listener stays
healthy and accepting connections. The failure is invisible at the socket layer and
reads as "device not found" all the way up through the native readers, which is how
a fleet-wide read outage presented as a per-device error. Registration is therefore
the bridge's job: it owns the port, so it owns keeping adb pointed at it.
"""

from __future__ import annotations

import os
import socket
import subprocess
import sys
import threading
import time

CONTAINER = os.environ.get("OMNI_CONTAINER", "omni-device-1")
LISTEN_HOST = "127.0.0.1"
LISTEN_PORT = int(os.environ.get("OMNI_BRIDGE_PORT", "5556"))
ADBD_HOST = os.environ.get("OMNI_ADBD_HOST", "127.0.0.1")
ADBD_PORT = os.environ.get("OMNI_ADBD_PORT", "5555")
BUFFER = 65536

ADB_BIN = os.environ.get("OMNI_ADB_BIN", "/usr/bin/adb")
REGISTER = os.environ.get("OMNI_ADB_REGISTER", "1").strip().lower() not in {"0", "false", "no"}
REGISTER_INTERVAL = float(os.environ.get("OMNI_ADB_REGISTER_INTERVAL", "30"))
TARGET = f"{LISTEN_HOST}:{LISTEN_PORT}"

_counter_lock = threading.Lock()
_sessions = 0


def log(message: str) -> None:
    print(message, flush=True)


def adb_state() -> str | None:
    """Host adb server's view of our target: 'device', 'offline', ... or None."""
    try:
        result = subprocess.run(
            [ADB_BIN, "devices"],
            capture_output=True, text=True, timeout=15, check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    for line in result.stdout.splitlines():
        parts = line.split()
        if len(parts) >= 2 and parts[0] == TARGET:
            return parts[1]
    return None


def register_with_adb() -> bool:
    """Point the host adb server at our loopback port. Idempotent, fail-soft."""
    state = adb_state()
    if state == "device":
        return True
    # A stale non-'device' entry (offline/unauthorized) is remembered by the adb
    # server, and `adb connect` against it reports "already connected" without
    # re-handshaking -- so it would never clear on its own. Drop it first.
    if state is not None:
        try:
            subprocess.run([ADB_BIN, "disconnect", TARGET],
                           capture_output=True, text=True, timeout=20, check=False)
        except (OSError, subprocess.TimeoutExpired):
            pass
    try:
        result = subprocess.run(
            [ADB_BIN, "connect", TARGET],
            capture_output=True, text=True, timeout=20, check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        log(f"register=failed reason={type(error).__name__} target={TARGET}")
        return False
    output = (result.stdout + result.stderr).strip().replace("\n", " ")
    new_state = adb_state()
    ok = new_state == "device"
    log(f"register={'ok' if ok else 'failed'} target={TARGET} "
        f"prior={state or 'absent'} now={new_state or 'absent'} adb={output[:120]}")
    return ok


def registration_loop(stop: threading.Event) -> None:
    """Re-register on an interval so an adb server restart self-heals.

    Nothing else in the stack watches this: the reader workers call `adb -s <serial>`
    and get "device not found", which looks like a broken vessel rather than a lost
    registration. Re-checking on a short interval bounds that outage to seconds.
    """
    while not stop.is_set():
        try:
            register_with_adb()
        except Exception as error:  # never let a registration bug kill the bridge
            log(f"register=error reason={type(error).__name__}: {error}")
        stop.wait(REGISTER_INTERVAL)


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
            # Popen(bufsize=0) provides FileIO: one bounded raw read returns
            # available bytes without waiting to fill BUFFER or using read1().
            data = process.stdout.read(BUFFER)
            if not data:
                break
            conn.sendall(data)
    except (OSError, ValueError):
        pass
    finally:
        try:
            conn.shutdown(socket.SHUT_WR)
        except OSError:
            pass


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

    stop = threading.Event()
    if REGISTER:
        # Start after bind: `adb connect` against a closed port would register an
        # offline entry, and the interval loop would treat it as needing a retry
        # anyway -- binding first makes the first registration meaningful.
        threading.Thread(target=registration_loop, args=(stop,), daemon=True).start()

    try:
        while True:
            conn, _ = listener.accept()
            conn.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            threading.Thread(target=handle, args=(conn,), daemon=True).start()
    except KeyboardInterrupt:
        return 0
    finally:
        stop.set()
        listener.close()


if __name__ == "__main__":
    sys.exit(main())
