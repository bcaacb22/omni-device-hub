#!/usr/bin/env python3
import grp
import json
import os
import re
import socketserver
import subprocess

SOCKET = "/run/realomni/profile-worker.sock"
SWITCH = "/usr/local/bin/switch-duoplus-profile-canary.sh"
HEX64 = re.compile(r"^[a-f0-9]{64}$")
LABEL = re.compile(r"^A(?:[1-9]|[1-9][0-9]{1,2})$")
HOST = re.compile(r"^[A-Za-z0-9.-]+$")
EXTRACT = re.compile(r"^/srv/redroid/duoplus-extracts/[A-Za-z0-9._-]+/20[0-9]{6}T[0-9]{6}Z$")


def require(condition, message):
    if not condition:
        raise ValueError(message)


def validate(data):
    required = {
        "profile", "extractDir", "proxyId", "proxyHost", "proxyPort",
        "proxyProtocol", "expectedExitIp", "tiktokVersionCode", "deviceId"
    }
    require(set(data) == required, "Unexpected profile-worker request fields.")
    require(LABEL.fullmatch(str(data["profile"])) is not None, "Invalid profile label.")
    require(EXTRACT.fullmatch(str(data["extractDir"])) is not None, "Invalid profile archive path.")
    require(isinstance(data["proxyId"], int) and data["proxyId"] > 0, "Invalid proxy id.")
    require(HOST.fullmatch(str(data["proxyHost"])) is not None, "Invalid proxy host.")
    require(isinstance(data["proxyPort"], int) and 1 <= data["proxyPort"] <= 65535, "Invalid proxy port.")
    require(data["proxyProtocol"] in ("http", "socks5"), "Invalid proxy protocol.")
    require(re.fullmatch(r"(?:[0-9]{1,3}\.){3}[0-9]{1,3}", str(data["expectedExitIp"])) is not None,
            "Invalid expected exit IP.")
    require(isinstance(data["tiktokVersionCode"], int) and data["tiktokVersionCode"] > 0,
            "Invalid TikTok version.")
    require(data["deviceId"] in (25, 27), "Device is not an approved execution slot.")
    return data


class Handler(socketserver.StreamRequestHandler):
    def handle(self):
        try:
            raw = self.rfile.readline(32769)
            require(raw and len(raw) <= 32768, "Invalid request size.")
            data = validate(json.loads(raw.decode("utf-8")))
            args = [
                SWITCH, data["profile"], data["extractDir"], str(data["proxyId"]),
                data["proxyHost"], str(data["proxyPort"]), data["proxyProtocol"],
                data["expectedExitIp"], str(data["tiktokVersionCode"]), str(data["deviceId"])
            ]
            result = subprocess.run(args, text=True, capture_output=True, timeout=14 * 60, check=False)
            if result.returncode:
                detail = (result.stdout + "\n" + result.stderr).strip()[-2000:]
                response = {"ok": False, "error": detail or f"Profile switch exited {result.returncode}."}
            else:
                response = {"ok": True, "output": result.stdout.strip()[-4000:]}
        except Exception as error:
            response = {"ok": False, "error": str(error)}
        self.wfile.write((json.dumps(response, separators=(",", ":")) + "\n").encode("utf-8"))


class Server(socketserver.UnixStreamServer):
    allow_reuse_address = True


def main():
    os.makedirs(os.path.dirname(SOCKET), mode=0o750, exist_ok=True)
    gid = grp.getgrnam("omni-hub").gr_gid
    os.chown(os.path.dirname(SOCKET), 0, gid)
    os.chmod(os.path.dirname(SOCKET), 0o750)
    if os.path.exists(SOCKET):
        os.unlink(SOCKET)
    with Server(SOCKET, Handler) as server:
        os.chown(SOCKET, 0, gid)
        os.chmod(SOCKET, 0o660)
        server.serve_forever()


if __name__ == "__main__":
    main()
