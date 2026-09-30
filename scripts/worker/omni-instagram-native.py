#!/usr/bin/env python3
"""Instagram native ReDroid worker.

Follows the omni-tiktok-native.py pattern: a Unix-socket server that the hub
calls to snapshot Instagram DM state from the device and to send approved
replies through the Instagram app UI.

Snapshot path: direct read of Instagram's DM SQLite database
(/data/data/com.instagram.android/databases/direct.db), captured 2026-09-21:
  session:   user_id (the logged-in account's Instagram ID), value (JSON)
  threads:   thread_id, recipient_ids, last_activity_time, is_unread_badging,
             thread_info (JSON: users[] with pk/username/full_name/profile_pic_url)
  messages:  thread_id, server_item_id, client_item_id, timestamp,
             message_type, text, message (JSON: user_id = SENDER, text)

Direction is inferred by comparing the sender inside the message JSON against
the session user_id. Send verification mirrors the TikTok worker: after the UI
send, poll direct.db until the outbound message is persisted, and return its
server_item_id as the external ID.

Offline parsing: `omni-instagram-native.py --parse <file.db>` runs the parser
against a local database file and prints the snapshot JSON (used by hub tests).
"""
import hashlib
import json
import os
import re
import shlex
import socketserver
import sqlite3
import subprocess
import tempfile
import time
import xml.etree.ElementTree as ET

SOCKET = "/run/realomni/instagram-native.sock"
# Device 1 is the x86 canary on worker-1 (DO NOT TOUCH without permission);
# device 28 is the ARM vessel on worker-2, reached over the loopback SSH tunnel.
SERIALS = {1: "127.0.0.1:5561", 28: "127.0.0.1:5562", 30: "127.0.0.1:5564"}
INSTAGRAM_PACKAGE = "com.instagram.android"
INSTAGRAM_ACTIVITY = "com.instagram.android/com.instagram.mainactivity.InstagramMainActivity"
REMOTE_DB = "/data/data/com.instagram.android/databases/direct.db"
VERIFICATION = "native-instagram-direct-db"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def run(args, timeout=60, binary=False):
    result = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout, check=False)
    if result.returncode:
        raise RuntimeError((result.stderr or result.stdout).decode("utf-8", "replace").strip() or "Android command failed.")
    return result.stdout if binary else result.stdout.decode("utf-8", "replace")


def adb(device_id, *args, timeout=60, binary=False):
    return run(["/usr/bin/adb", "-s", SERIALS[device_id], *map(str, args)], timeout=timeout, binary=binary)


def adb_uid(device_id):
    """The uid adbd is currently running as, or None when it cannot be read."""
    try:
        output = adb(device_id, "shell", "id -u", timeout=20).strip()
    except Exception:
        return None
    return int(output) if output.isdigit() else None


def ensure_adb_root(device_id):
    """Instagram's direct.db lives in another app's private directory, which the
    default shell uid cannot read, so the worker needs adbd running as root.

    Root is per-adbd-instance: a phone container or VM restart returns adbd to
    uid 2000 and every snapshot would then fail. Asking for root unconditionally
    would restart adbd on every call and disrupt work in flight, so check the
    uid first. `adb root` exits 0 even on images that refuse it, so the uid is
    re-read afterwards rather than trusting the command's status.
    """
    if adb_uid(device_id) == 0:
        return
    try:
        run(["/usr/bin/adb", "-s", SERIALS[device_id], "root"], timeout=30)
    except Exception:
        pass
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        try:
            run(["/usr/bin/adb", "-s", SERIALS[device_id], "wait-for-device"], timeout=10)
        except Exception:
            pass
        if adb_uid(device_id) == 0:
            return
        time.sleep(1)
    raise RuntimeError(
        f"adbd on device {device_id} is not running as root; Instagram's direct.db "
        "cannot be read. The image must be debuggable for `adb root` to apply."
    )


def bounds(node):
    match = re.fullmatch(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", node.get("bounds", ""))
    require(match, "Android control bounds are unavailable.")
    x1, y1, x2, y2 = map(int, match.groups())
    return ((x1 + x2) // 2, (y1 + y2) // 2)


def node_rect(node):
    match = re.fullmatch(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", node.get("bounds", ""))
    if not match:
        return None
    return tuple(map(int, match.groups()))


def dump_window(device_id, attempts=3):
    last = None
    for attempt in range(attempts):
        try:
            adb(device_id, "shell", "uiautomator", "dump", "/sdcard/omni-window.xml", timeout=25)
            xml = adb(device_id, "shell", "cat", "/sdcard/omni-window.xml", timeout=10)
            return ET.fromstring(xml)
        except Exception as error:
            last = error
            time.sleep(2)
    raise RuntimeError(f"Android UI dump failed: {last}")


def dump_nodes(device_id):
    return list(dump_window(device_id).iter("node"))


def find_node(nodes, *, text=None, desc=None, klass=None, upper_y=None):
    for node in nodes:
        if text is not None and node.get("text") != text:
            continue
        if desc is not None and node.get("content-desc") != desc:
            continue
        if klass is not None and node.get("class") != klass:
            continue
        if upper_y is not None and bounds(node)[1] >= upper_y:
            continue
        return node
    return None


def tap(device_id, node):
    x, y = bounds(node)
    adb(device_id, "shell", "input", "tap", x, y)


def wait_node(device_id, timeout=15, **selector):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            node = find_node(dump_nodes(device_id), **selector)
            if node is not None:
                return node
        except Exception:
            pass
        time.sleep(1)
    raise RuntimeError("Instagram did not expose the expected Android control.")


def dismiss_known_prompts(device_id):
    labels = ("Not now", "DON'T ALLOW", "Don't allow", "Skip", "Not Now", "Got it", "OK",
              "Maybe later", "No thanks", "Allow", "Deny")
    for _ in range(5):
        nodes = dump_nodes(device_id)
        node = next((find_node(nodes, text=label) for label in labels if find_node(nodes, text=label)), None)
        if node is None:
            return
        tap(device_id, node)
        time.sleep(1)


def clear_focused_text(device_id, length=1200):
    adb(device_id, "shell", "input", "keycombination", "113", "29")
    adb(device_id, "shell", "input", "keyevent", "KEYCODE_DEL")


def type_ascii(device_id, value):
    require(value and len(value) <= 1000, "Instagram message must be between 1 and 1000 characters.")
    require(not any(ch in value for ch in "\r\n"), "Instagram message cannot contain a line break yet.")
    require(all(0x20 <= ord(ch) <= 0x7e for ch in value), "Instagram message currently supports printable ASCII only.")
    adb(device_id, "shell", "input", "text", shlex.quote(value.replace(" ", "%s")), timeout=20)


def am_start(device_id, *args, attempts=3):
    last = None
    for attempt in range(attempts):
        try:
            return adb(device_id, "shell", "am", "start", "-W", *args, timeout=30)
        except Exception as error:
            last = error
            time.sleep(4)
    raise RuntimeError(f"Instagram could not be started: {last}")


def cold_start_instagram(device_id):
    adb(device_id, "shell", "input", "keyevent", "KEYCODE_HOME")
    for attempt in range(3):
        try:
            adb(device_id, "shell", "am", "force-stop", INSTAGRAM_PACKAGE, timeout=20)
            break
        except Exception:
            if attempt == 2:
                raise
            time.sleep(3)
    time.sleep(3)
    am_start(device_id, "-n", INSTAGRAM_ACTIVITY)
    time.sleep(6)
    dismiss_known_prompts(device_id)


def wait_for_any(device_id, selectors, timeout=25):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            nodes = dump_nodes(device_id)
            for selector in selectors:
                node = find_node(nodes, **selector)
                if node is not None:
                    return node, nodes
        except Exception:
            pass
        time.sleep(2)
    return None, []


# ---------------------------------------------------------------- direct.db

def _message_sender_and_body(message_json, text):
    """The `message` column holds the item JSON; its user_id is the SENDER."""
    try:
        blob = json.loads(message_json or "{}")
    except Exception:
        blob = {}
    sender = blob.get("user_id") or blob.get("sender_id") or blob.get("sender")
    body = text if text else blob.get("text") or ""
    if not isinstance(body, str):
        body = ""
    return (str(sender) if sender is not None else None), body


def _direction(sender, self_id):
    if sender is None or not self_id:
        return None
    return "outbound" if sender == str(self_id) else "inbound"


def _thread_peer(thread_info, recipient_ids, self_id):
    try:
        info = json.loads(thread_info or "{}")
    except Exception:
        info = {}
    users = info.get("users") or info.get("canonical_users") or []
    peer = None
    if isinstance(users, list):
        for candidate in users:
            if not isinstance(candidate, dict):
                continue
            uid = str(candidate.get("pk") or candidate.get("pk_id") or candidate.get("user_id") or "")
            if uid and uid != str(self_id or ""):
                peer = candidate
                break
    if peer is not None:
        return {
            "externalId": str(peer.get("pk") or peer.get("pk_id") or peer.get("user_id") or "") or None,
            "username": peer.get("username") or None,
            "displayName": peer.get("full_name") or peer.get("display_name") or None,
            "avatarUrl": peer.get("profile_pic_url") or None,
        }
    ids = [part.strip() for part in (recipient_ids or "").split(",")
           if part.strip() and part.strip() != str(self_id or "")]
    return {
        "externalId": ids[0] if ids else None,
        "username": info.get("username") or info.get("canonical_username") or None,
        "displayName": info.get("full_name") or info.get("display_name") or None,
        "avatarUrl": None,
    }


def parse_direct_db(host_path):
    """Parse a captured direct.db into the hub snapshot shape. Pure function.

    Database-level failures propagate: an empty table is a real answer (the inbox
    has no DMs yet), but a missing table or column means Instagram changed its
    schema, and that must surface rather than silently reporting zero threads.
    Per-row JSON parsing stays lenient - one malformed row must not void a
    snapshot the device actually delivered.
    """
    db = sqlite3.connect(host_path)
    db.row_factory = sqlite3.Row
    try:
        # The session row identifies the logged-in account; its absence means
        # this capture is not usable as proof of anything.
        row = db.execute("SELECT user_id FROM session LIMIT 1").fetchone()
        self_id = str(row["user_id"]) if row and row["user_id"] is not None else None

        messages = []
        latest = {}  # thread_id -> (timestamp, message dict)
        rows = db.execute(
            "SELECT thread_id, server_item_id, client_item_id, timestamp, message_type, text, message "
            "FROM messages ORDER BY timestamp ASC LIMIT 5000"
        ).fetchall()
        for row in rows:
            sender, body = _message_sender_and_body(row["message"], row["text"])
            message_type = str(row["message_type"] or "")
            message = {
                "externalId": row["server_item_id"] or row["client_item_id"] or "",
                "conversationExternalId": row["thread_id"] or "",
                "type": message_type or "text",
                "direction": _direction(sender, self_id),
                "sentTime": int(row["timestamp"] or 0),
                "body": body,
                "statusCode": 0,
                "readStatus": 0,
                "media": bool(message_type) and message_type != "text" and not body,
            }
            if not message["externalId"]:
                continue
            messages.append(message)
            thread_id = message["conversationExternalId"]
            if thread_id and (thread_id not in latest or message["sentTime"] >= latest[thread_id][0]):
                latest[thread_id] = (message["sentTime"], message)

        conversations = []
        rows = db.execute(
            "SELECT thread_id, recipient_ids, last_activity_time, is_unread_badging, thread_info "
            "FROM threads ORDER BY last_activity_time DESC LIMIT 500"
        ).fetchall()
        for row in rows:
            thread_id = row["thread_id"] or ""
            last = latest.get(thread_id)
            last_message = last[1] if last else None
            conversations.append({
                "externalId": thread_id,
                "peer": _thread_peer(row["thread_info"], row["recipient_ids"], self_id),
                # direct.db exposes an unread badge flag, not a count; the hub
                # only needs >0 to mark needs_reply.
                "unreadCount": 1 if int(row["is_unread_badging"] or 0) else 0,
                "lastMessageExternalId": last_message["externalId"] if last_message else None,
                "lastMessageBody": last_message["body"] if last_message else None,
                "lastMessageDirection": last_message["direction"] if last_message else None,
                "lastMessageTime": last[0] if last else int(row["last_activity_time"] or 0),
            })

        return {"selfExternalId": self_id, "conversations": conversations, "messages": messages}
    finally:
        db.close()


def fetch_direct_db(device_id, dest_dir):
    """Copy direct.db (+WAL sidecars) off the device. Returns the local path.

    Raises on any failure that means the snapshot cannot be trusted: the device
    is unreachable, or Instagram's database is missing/unreadable. Returning an
    empty snapshot instead would silently report "0 conversations" for an outage
    - which is exactly how a terminated worker VM once looked like a healthy sync.
    The WAL sidecars are best-effort: a locked main DB is still readable without them.
    """
    local_tmp = f"/data/local/tmp/omni-direct-{os.getpid()}.db"
    copied = []
    ensure_adb_root(device_id)
    try:
        for suffix in ("", "-wal", "-shm"):
            try:
                adb(device_id, "shell", f"cp {REMOTE_DB}{suffix} {local_tmp}{suffix} 2>/dev/null && chmod 644 {local_tmp}{suffix}")
                copied.append(suffix)
            except Exception as error:
                if not suffix:
                    raise RuntimeError(
                        f"Instagram direct.db could not be read from device {device_id}: {error}"
                    ) from error
        host_path = os.path.join(dest_dir, "direct.db")
        for suffix in copied:
            run(["/usr/bin/adb", "-s", SERIALS[device_id], "pull", f"{local_tmp}{suffix}", f"{host_path}{suffix}"], timeout=30)
        if not os.path.isfile(host_path):
            raise RuntimeError(f"Instagram direct.db did not arrive from device {device_id}.")
        return host_path
    finally:
        for suffix in ("", "-wal", "-shm"):
            try:
                adb(device_id, "shell", f"rm -f {local_tmp}{suffix} 2>/dev/null")
            except Exception:
                pass


def snapshot_db(device_id):
    dest_dir = tempfile.mkdtemp(prefix="omni-ig-")
    try:
        host_path = fetch_direct_db(device_id, dest_dir)
        parsed = parse_direct_db(host_path)
        return {"deviceId": device_id, **parsed}
    finally:
        for name in os.listdir(dest_dir):
            try:
                os.unlink(os.path.join(dest_dir, name))
            except Exception:
                pass
        try:
            os.rmdir(dest_dir)
        except Exception:
            pass


def find_sent_message(host_path, thread_id, body, earliest_ms, self_id):
    """Locate the approved outbound message once Instagram persisted it."""
    db = sqlite3.connect(host_path)
    db.row_factory = sqlite3.Row
    try:
        rows = db.execute(
            "SELECT server_item_id, client_item_id, timestamp, text, message FROM messages "
            "WHERE thread_id=? AND timestamp>=? ORDER BY timestamp DESC LIMIT 50",
            (thread_id, earliest_ms)
        ).fetchall()
    except Exception:
        return None
    finally:
        db.close()
    fallback = None
    for row in rows:
        sender, text = _message_sender_and_body(row["message"], row["text"])
        if text != body:
            continue
        if self_id and sender and sender != str(self_id):
            continue
        found = {"externalId": row["server_item_id"] or row["client_item_id"] or "",
                 "sentTime": int(row["timestamp"] or 0)}
        if not found["externalId"]:
            continue
        # Prefer the server-assigned ID; it is stable across re-syncs.
        if row["server_item_id"]:
            return found
        fallback = fallback or found
    return fallback


def send_message(device_id, conversation_id, peer_username, peer_display_name, body, action_id):
    """Send an approved reply through the Instagram app UI, then verify it in direct.db."""
    started_ms = int(time.time() * 1000) - 5000
    cold_start_instagram(device_id)
    # Navigate to DMs
    dm_selectors = [
        {"desc": "Direct"}, {"desc": "Messenger"}, {"desc": "Direct messages"},
        {"text": "Direct"}, {"desc": "Inbox"},
    ]
    node, nodes = wait_for_any(device_id, dm_selectors, timeout=15)
    if node is None:
        raise RuntimeError("Instagram DM entry point is unavailable.")
    tap(device_id, node)
    time.sleep(4)
    dismiss_known_prompts(device_id)

    # Find the conversation by peer username.
    nodes = dump_nodes(device_id)
    peer_node = find_node(nodes, text=peer_username) or find_node(nodes, desc=peer_username)
    if peer_node is None:
        # Try searching
        search_selectors = [{"desc": "Search"}, {"text": "Search"}, {"desc": "Search conversations"}]
        search_node, nodes = wait_for_any(device_id, search_selectors, timeout=10)
        if search_node is not None:
            tap(device_id, search_node)
            time.sleep(2)
            clear_focused_text(device_id)
            type_ascii(device_id, peer_username)
            time.sleep(3)
            nodes = dump_nodes(device_id)
            peer_node = find_node(nodes, text=peer_username) or find_node(nodes, desc=peer_username)
    require(peer_node is not None, f"Instagram conversation with {peer_username} is not visible.")
    tap(device_id, peer_node)
    time.sleep(4)
    dismiss_known_prompts(device_id)

    # Find the composer and type the message.
    composer_selectors = [
        {"desc": "Message"}, {"desc": "Type a message"}, {"text": "Message..."},
        {"text": "Message…"}, {"desc": "Send a message"},
    ]
    composer, nodes = wait_for_any(device_id, composer_selectors, timeout=10)
    require(composer is not None, "Instagram message composer is unavailable.")
    tap(device_id, composer)
    time.sleep(1)
    clear_focused_text(device_id)
    type_ascii(device_id, body)
    time.sleep(1)
    # The draft must match the approved body exactly before send is tapped.
    nodes = dump_nodes(device_id)
    draft = find_node(nodes, klass="android.widget.EditText")
    require(draft is not None and draft.get("text") == body, "Instagram draft did not match the approved message.")

    # Find and tap send.
    send_selectors = [{"desc": "Send"}, {"text": "Send"}, {"desc": "Send message"}]
    send_node, nodes = wait_for_any(device_id, send_selectors, timeout=10)
    require(send_node is not None, "Instagram send control is unavailable.")
    tap(device_id, send_node)

    # Verify by polling direct.db until Instagram persists the outbound message.
    verified = None
    dest_dir = tempfile.mkdtemp(prefix="omni-ig-verify-")
    try:
        for _ in range(10):
            time.sleep(2)
            try:
                host_path = fetch_direct_db(device_id, dest_dir)
            except Exception:
                # A transient ADB hiccup must not abort verification of a message
                # that may already be sent; keep polling for the remaining window.
                continue
            try:
                parsed_self = parse_direct_db(host_path).get("selfExternalId")
                verified = find_sent_message(host_path, conversation_id, body, started_ms, parsed_self)
            except Exception:
                verified = None
            for name in os.listdir(dest_dir):
                try:
                    os.unlink(os.path.join(dest_dir, name))
                except Exception:
                    pass
            if verified:
                break
    finally:
        try:
            os.rmdir(dest_dir)
        except Exception:
            pass
    require(verified is not None, "Instagram did not persist the approved outbound message in direct.db.")

    screenshot = adb(device_id, "exec-out", "screencap", "-p", timeout=20, binary=True)
    return {"verified": True, "verification": VERIFICATION,
            "externalId": verified["externalId"], "sentTime": verified["sentTime"],
            "screenshotSha256": hashlib.sha256(screenshot).hexdigest(), "deviceId": device_id}


class Handler(socketserver.StreamRequestHandler):
    def handle(self):
        try:
            data = json.loads(self.rfile.readline().decode("utf-8"))
            action = data.get("action")
            if action == "snapshot":
                result = snapshot_db(data["deviceId"])
                self.wfile.write(json.dumps({"ok": True, "snapshot": result}).encode() + b"\n")
            elif action == "send":
                result = send_message(
                    data["deviceId"], data.get("conversationExternalId"),
                    data.get("peerUsername"), data.get("peerDisplayName", ""),
                    data["body"], data.get("actionId", ""))
                self.wfile.write(json.dumps({"ok": True, "result": result}).encode() + b"\n")
            else:
                self.wfile.write(json.dumps({"ok": False, "error": f"Unsupported action: {action}"}).encode() + b"\n")
        except Exception as error:
            self.wfile.write(json.dumps({"ok": False, "error": str(error)}).encode() + b"\n")


def main():
    os.makedirs(os.path.dirname(SOCKET), exist_ok=True)
    if os.path.exists(SOCKET):
        os.unlink(SOCKET)
    server = socketserver.ThreadingUnixStreamServer(SOCKET, Handler)
    os.chmod(SOCKET, 0o666)
    server.serve_forever()


if __name__ == "__main__":
    import sys
    if len(sys.argv) == 3 and sys.argv[1] == "--parse":
        print(json.dumps(parse_direct_db(sys.argv[2])))
    else:
        main()
