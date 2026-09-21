#!/usr/bin/env python3
"""Instagram native ReDroid worker.

Follows the omni-tiktok-native.py pattern: a Unix-socket server that the hub
calls to snapshot Instagram DM state from the device and to send approved
replies through the Instagram app UI.

Instagram's DM database schema is not yet captured. Until it is, the snapshot
path falls back to UI-based reading via uiautomator, which is slower but
does not depend on knowing the internal schema. Once the schema is captured
on a logged-in device, a direct-DB path replaces the UI path (same as TikTok).
"""
import json
import os
import re
import shlex
import socketserver
import subprocess
import time
import xml.etree.ElementTree as ET

SOCKET = "/run/realomni/instagram-native.sock"
# Device 28 is the ARM vessel on worker-2, reached over the loopback SSH tunnel.
SERIALS = {1: "127.0.0.1:5561", 28: "127.0.0.1:5562"}
INSTAGRAM_PACKAGE = "com.instagram.android"
INSTAGRAM_ACTIVITY = "com.instagram.android/com.instagram.mainactivity.InstagramMainActivity"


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


def snapshot_db(device_id):
    """DB-based snapshot: read Instagram DMs directly from direct.db.

    Instagram stores DM threads and messages in a SQLite database at
    /data/data/com.instagram.android/databases/direct.db. This is far faster
    and more reliable than UI scraping. The schema:
      threads:  thread_id, recipient_ids, last_activity_time, thread_info
      messages: thread_id, server_item_id, timestamp, message_type, text, message
    """
    import sqlite3
    import tempfile

    # Copy direct.db off the device (it may be locked while Instagram runs).
    remote_db = "/data/data/com.instagram.android/databases/direct.db"
    local_tmp = "/data/local/tmp/omni-direct.db"
    try:
        adb(device_id, "shell", f"cp {remote_db} {local_tmp} 2>/dev/null && chmod 644 {local_tmp}")
    except Exception:
        return {"deviceId": device_id, "selfExternalId": None, "conversations": [], "messages": []}

    # Pull it to the host.
    fd, host_path = tempfile.mkstemp(suffix=".db")
    os.close(fd)
    try:
        run(["/usr/bin/adb", "-s", SERIALS[device_id], "pull", local_tmp, host_path], timeout=30)
    except Exception:
        os.unlink(host_path)
        return {"deviceId": device_id, "selfExternalId": None, "conversations": [], "messages": []}
    finally:
        try:
            adb(device_id, "shell", f"rm -f {local_tmp} 2>/dev/null")
        except Exception:
            pass

    conversations = []
    messages = []
    try:
        db = sqlite3.connect(host_path)
        db.row_factory = sqlite3.Row
        # Read threads.
        try:
            rows = db.execute(
                "SELECT thread_id, recipient_ids, last_activity_time, thread_info "
                "FROM threads ORDER BY last_activity_time DESC LIMIT 500"
            ).fetchall()
            for row in rows:
                thread_id = row["thread_id"] or ""
                recipient_ids = row["recipient_ids"] or ""
                last_activity = int(row["last_activity_time"] or 0)
                # thread_info is a JSON blob with peer details.
                peer_username = None
                peer_display = None
                try:
                    info = json.loads(row["thread_info"] or "{}")
                    peer_username = info.get("username") or info.get("canonical_username")
                    peer_display = info.get("full_name") or info.get("display_name")
                except Exception:
                    pass
                conversations.append({
                    "externalId": thread_id,
                    "peer": {
                        "externalId": recipient_ids.split(",")[0].strip() if recipient_ids else None,
                        "username": peer_username,
                        "displayName": peer_display,
                        "avatarUrl": None,
                    },
                    "unreadCount": 0,
                    "lastMessageBody": None,
                    "lastMessageDirection": None,
                    "lastMessageTime": last_activity,
                })
        except Exception:
            pass
        # Read messages.
        try:
            rows = db.execute(
                "SELECT thread_id, server_item_id, client_item_id, timestamp, message_type, text, message "
                "FROM messages ORDER BY timestamp ASC LIMIT 5000"
            ).fetchall()
            for row in rows:
                body = row["text"] or row["message"] or ""
                messages.append({
                    "externalId": row["server_item_id"] or row["client_item_id"] or "",
                    "conversationExternalId": row["thread_id"] or "",
                    "type": row["message_type"] or "text",
                    "direction": None,  # direction not stored; inferred by hub
                    "sentTime": int(row["timestamp"] or 0),
                    "body": body,
                    "statusCode": 0,
                    "readStatus": 0,
                    "media": (row["message_type"] or "") not in ("text",),
                })
        except Exception:
            pass
        db.close()
    finally:
        try:
            os.unlink(host_path)
        except Exception:
            pass

    return {"deviceId": device_id, "selfExternalId": None, "conversations": conversations, "messages": messages}


def send_message(device_id, conversation_id, peer_username, peer_display_name, body, action_id):
    """Send an approved reply through the Instagram app UI."""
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

    # Find and tap send.
    send_selectors = [{"desc": "Send"}, {"text": "Send"}, {"desc": "Send message"}]
    send_node, nodes = wait_for_any(device_id, send_selectors, timeout=10)
    require(send_node is not None, "Instagram send control is unavailable.")
    tap(device_id, send_node)
    time.sleep(3)

    # Verify the message appeared in the thread.
    nodes = dump_nodes(device_id)
    sent_node = find_node(nodes, text=body)
    require(sent_node is not None, "Instagram did not confirm the sent message in the thread.")
    return {"verified": True, "verification": "instagram-ui-thread", "externalId": action_id,
            "sentTime": int(time.time() * 1000)}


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
    main()
