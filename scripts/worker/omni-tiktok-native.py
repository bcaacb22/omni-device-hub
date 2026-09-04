#!/usr/bin/env python3
import grp
import hashlib
import json
import os
import re
import subprocess
import socketserver
import sqlite3
import time
import xml.etree.ElementTree as ET

SOCKET = "/run/realomni/tiktok-native.sock"
ROOTS = {
    25: "/srv/redroid/device-2/data/com.zhiliaoapp.musically/databases",
    27: "/srv/redroid/device-15-canary/data/com.zhiliaoapp.musically/databases",
}
SERIALS = {25: "127.0.0.1:5558", 27: "127.0.0.1:5561"}
TIKTOK_PACKAGE = "com.zhiliaoapp.musically"
TIKTOK_ACTIVITY = "com.ss.android.ugc.aweme.splash.SplashActivity"

def require(condition, message):
    if not condition:
        raise ValueError(message)

def ro(path):
    return sqlite3.connect("file:" + path + "?mode=ro", uri=True)

def run(args, timeout=30, binary=False):
    result = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout, check=False)
    if result.returncode:
        raise RuntimeError((result.stderr or result.stdout).decode("utf-8", "replace").strip() or "Android command failed.")
    return result.stdout if binary else result.stdout.decode("utf-8", "replace")

def adb(device_id, *args, timeout=30, binary=False):
    return run(["/usr/bin/adb", "-s", SERIALS[device_id], *map(str, args)], timeout=timeout, binary=binary)

def bounds(node):
    match = re.fullmatch(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", node.get("bounds", ""))
    require(match, "Android control bounds are unavailable.")
    x1, y1, x2, y2 = map(int, match.groups())
    return ((x1 + x2) // 2, (y1 + y2) // 2)

def dump_nodes(device_id):
    adb(device_id, "shell", "uiautomator", "dump", "/sdcard/omni-window.xml", timeout=20)
    xml = adb(device_id, "shell", "cat", "/sdcard/omni-window.xml", timeout=10)
    return list(ET.fromstring(xml).iter("node"))

def find_node(nodes, *, text=None, desc=None, klass=None, upper_y=None):
    for node in nodes:
        if text is not None and node.get("text") != text: continue
        if desc is not None and node.get("content-desc") != desc: continue
        if klass is not None and node.get("class") != klass: continue
        if upper_y is not None and bounds(node)[1] >= upper_y: continue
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
            if node is not None: return node
        except Exception:
            pass
        time.sleep(1)
    raise RuntimeError("TikTok did not expose the expected Android control.")

def dismiss_known_prompts(device_id):
    labels = ("Not now", "DON’T ALLOW", "DON'T ALLOW", "Don’t allow", "Don't allow")
    for _ in range(4):
        nodes = dump_nodes(device_id)
        node = next((find_node(nodes, text=label) for label in labels if find_node(nodes, text=label)), None)
        if node is None: return
        tap(device_id, node)
        time.sleep(1)

def clear_focused_text(device_id, length=1200):
    adb(device_id, "shell", "input", "keycombination", "113", "29")
    adb(device_id, "shell", "input", "keyevent", "KEYCODE_DEL")

def type_ascii(device_id, value):
    require(value and len(value) <= 1000, "TikTok message must be between 1 and 1000 characters.")
    require(not any(ch in value for ch in "\r\n"), "TikTok message cannot contain a line break yet.")
    require(all(0x20 <= ord(ch) <= 0x7e for ch in value), "TikTok message currently supports printable ASCII only.")
    adb(device_id, "shell", "input", "text", value.replace(" ", "%s"), timeout=20)

def locate_im_database(device_id):
    root = ROOTS[device_id]
    require(os.path.isdir(root), "TikTok database directory is unavailable.")
    candidates = []
    for name in os.listdir(root):
        match = re.fullmatch(r"(\d+)_im\.db", name)
        if not match: continue
        path = os.path.join(root, name)
        try:
            db = ro(path)
            count = db.execute("select count(*) from conversation_list").fetchone()[0]
            db.close()
            candidates.append((count, int(match.group(1)), path))
        except sqlite3.Error:
            pass
    require(candidates, "No readable TikTok IM database is present for this profile.")
    count, self_id, path = max(candidates)
    require(count > 0, "The loaded TikTok profile has no locally cached conversations.")
    return self_id, path

def text_body(kind, content):
    try:
        parsed = json.loads(content or "")
        if isinstance(parsed, dict) and isinstance(parsed.get("text"), str):
            return parsed["text"]
    except Exception:
        pass
    if kind == 15 and content == "placeholder":
        return None
    return content if content and content not in ("{}", "placeholder") else None

def snapshot(device_id):
    root = ROOTS[device_id]
    self_id, im_path = locate_im_database(device_id)
    contact_path = os.path.join(root, f"db_im_contact-{self_id}")
    require(os.path.isfile(contact_path), "The TikTok peer identity database is unavailable.")
    im = ro(im_path)
    contacts = ro(contact_path)
    contact = contacts.execute("select UID, UNIQUE_ID, NICK_NAME, AVATAR_THUMB from IM_USER_BASE_INFO").fetchall()
    people = {int(row[0]): {"externalId": str(row[0]), "username": row[1], "displayName": row[2], "avatarUrl": row[3]} for row in contact}
    conversations = []
    rows = im.execute("""
      select l.conversation_id, l.unread_count, l.updated_time, l.last_msg_uuid,
             m.type, m.sender, m.created_time, m.content
        from conversation_list l left join msg m on m.msg_uuid = l.last_msg_uuid
       order by l.updated_time desc limit 1000
    """).fetchall()
    for row in rows:
        conv_id = row[0]
        peer_rows = im.execute("select user_id from participant where conversation_id=? and user_id<>?", (conv_id, self_id)).fetchall()
        peer_id = int(peer_rows[0][0]) if peer_rows else None
        peer = people.get(peer_id, {"externalId": str(peer_id) if peer_id else None, "username": None, "displayName": None, "avatarUrl": None})
        conversations.append({
            "externalId": conv_id, "peer": peer, "unreadCount": max(0, int(row[1] or 0)),
            "updatedTime": int(row[2] or 0), "lastMessageExternalId": row[3],
            "lastMessageBody": text_body(int(row[4] or 0), row[7]),
            "lastMessageDirection": "outbound" if int(row[5] or 0) == self_id else "inbound",
            "lastMessageTime": int(row[6] or row[2] or 0),
        })
    messages = []
    for row in im.execute("""
      select msg_uuid, conversation_id, type, sender, created_time, content, status, read_status, deleted
        from msg order by created_time asc limit 10000
    """):
        if int(row[8] or 0): continue
        kind = int(row[2] or 0)
        messages.append({
            "externalId": row[0], "conversationExternalId": row[1], "type": kind,
            "direction": "outbound" if int(row[3] or 0) == self_id else "inbound",
            "sentTime": int(row[4] or 0), "body": text_body(kind, row[5]),
            "statusCode": int(row[6] or 0), "readStatus": int(row[7] or 0),
            "media": kind not in (7,),
        })
    im.close(); contacts.close()
    return {"deviceId": device_id, "selfExternalId": str(self_id), "conversations": conversations, "messages": messages}

def matching_outbound(device_id, conversation_id, body, earliest_ms):
    self_id, path = locate_im_database(device_id)
    db = ro(path)
    rows = db.execute("""select msg_uuid,created_time,content,status,read_status from msg
      where conversation_id=? and sender=? and created_time>=? and deleted=0 order by created_time desc limit 50""",
      (conversation_id, self_id, earliest_ms)).fetchall()
    db.close()
    for row in rows:
        if text_body(7, row[2]) == body:
            return {"externalId": row[0], "sentTime": int(row[1]), "statusCode": int(row[3] or 0), "readStatus": int(row[4] or 0)}
    return None

def navigate_to_chat(device_id, peer_username, peer_display_name):
    adb(device_id, "shell", "am", "start", "-W", "-n", f"{TIKTOK_PACKAGE}/{TIKTOK_ACTIVITY}", timeout=30)
    time.sleep(7)
    dismiss_known_prompts(device_id)
    nodes = dump_nodes(device_id)
    inbox = find_node(nodes, desc="Inbox") or find_node(nodes, text="Inbox")
    require(inbox is not None, "TikTok Inbox control is unavailable.")
    tap(device_id, inbox); time.sleep(5); dismiss_known_prompts(device_id)
    search = find_node(dump_nodes(device_id), desc="Search", upper_y=220)
    require(search is not None, "TikTok inbox search control is unavailable.")
    tap(device_id, search); time.sleep(2)
    field = wait_node(device_id, klass="android.widget.EditText", timeout=10)
    tap(device_id, field); clear_focused_text(device_id, 120)
    type_ascii(device_id, peer_username); time.sleep(4)
    result = find_node(dump_nodes(device_id), text=peer_username)
    require(result is not None, f"TikTok could not find @{peer_username} in inbox search.")
    tap(device_id, result); time.sleep(5)
    nodes = dump_nodes(device_id)
    composer = find_node(nodes, klass="android.widget.EditText")
    require(composer is not None and composer.get("text") in ("Message...", "Message…", ""), "TikTok message composer is unavailable.")
    if peer_display_name:
        require(find_node(nodes, text=peer_display_name) is not None or find_node(nodes, desc=peer_display_name) is not None,
          "TikTok opened a different conversation than the approved recipient.")
    return composer

def send_message(device_id, conversation_id, peer_username, peer_display_name, body, action_id):
    require(device_id in SERIALS, "Device is not an approved TikTok execution slot.")
    require(re.fullmatch(r"[0-9a-f-]{16,64}", action_id, re.I), "TikTok action id is invalid.")
    started_ms = int(time.time() * 1000) - 5000
    composer = navigate_to_chat(device_id, peer_username, peer_display_name)
    tap(device_id, composer)
    try:
        type_ascii(device_id, body); time.sleep(2)
        nodes = dump_nodes(device_id)
        draft = find_node(nodes, klass="android.widget.EditText")
        require(draft is not None and draft.get("text") == body, "TikTok draft did not match the approved message.")
        send = find_node(nodes, desc="Send")
        require(send is not None, "TikTok send control is unavailable after drafting.")
        tap(device_id, send)
    except Exception:
        try: clear_focused_text(device_id, len(body) + 10)
        except Exception: pass
        raise
    verified = None
    for _ in range(15):
        time.sleep(2)
        verified = matching_outbound(device_id, conversation_id, body, started_ms)
        if verified: break
    require(verified is not None, "TikTok did not persist the approved outbound message in its local database.")
    screenshot = adb(device_id, "exec-out", "screencap", "-p", timeout=20, binary=True)
    return {**verified, "verified": True, "verification": "native-tiktok-im-db",
      "screenshotSha256": hashlib.sha256(screenshot).hexdigest(), "deviceId": device_id}

class Handler(socketserver.StreamRequestHandler):
    def handle(self):
        try:
            raw = self.rfile.readline(32769)
            require(raw and len(raw) <= 32768, "Invalid request size.")
            data = json.loads(raw.decode("utf-8"))
            require(data["deviceId"] in ROOTS, "Device is not an approved TikTok execution slot.")
            if data.get("action") == "snapshot":
                require(set(data) == {"action", "deviceId"}, "Unexpected native TikTok snapshot fields.")
                response = {"ok": True, "snapshot": snapshot(data["deviceId"])}
            elif data.get("action") == "send":
                require(set(data) == {"action", "deviceId", "conversationExternalId", "peerUsername", "peerDisplayName", "body", "actionId"},
                  "Unexpected native TikTok send fields.")
                response = {"ok": True, "result": send_message(data["deviceId"], data["conversationExternalId"],
                  data["peerUsername"], data["peerDisplayName"], data["body"], data["actionId"])}
            else:
                raise ValueError("Unsupported native TikTok action.")
        except Exception as error:
            response = {"ok": False, "error": str(error)}
        self.wfile.write((json.dumps(response, separators=(",", ":"), ensure_ascii=False) + "\n").encode("utf-8"))

class Server(socketserver.UnixStreamServer):
    allow_reuse_address = True

def main():
    directory = os.path.dirname(SOCKET)
    os.makedirs(directory, mode=0o750, exist_ok=True)
    gid = grp.getgrnam("omni-hub").gr_gid
    os.chown(directory, 0, gid); os.chmod(directory, 0o750)
    if os.path.exists(SOCKET): os.unlink(SOCKET)
    with Server(SOCKET, Handler) as server:
        os.chown(SOCKET, 0, gid); os.chmod(SOCKET, 0o660)
        server.serve_forever()

if __name__ == "__main__": main()
