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


HANDLE = re.compile(r"[a-z0-9._]{2,24}")
ROW_BUTTONS = ("Follow", "Follow back", "Following", "Friends", "Requested", "Remove", "Message")
ROW_BADGES = ("Follows you", "Friends", "Suggested", "New", "Verified")
PROFILE_STATES = ("Follow back", "Following", "Friends", "Requested", "Edit profile", "Edit", "Follow")
CONTAINER_SUFFIXES = ("ViewGroup", "LinearLayout", "RelativeLayout", "FrameLayout", "ConstraintLayout", "RecyclerView")

def node_rect(node):
    match = re.fullmatch(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", node.get("bounds", ""))
    if not match: return None
    return tuple(map(int, match.groups()))

def dump_root(device_id):
    adb(device_id, "shell", "uiautomator", "dump", "/sdcard/omni-window.xml", timeout=20)
    xml = adb(device_id, "shell", "cat", "/sdcard/omni-window.xml", timeout=10)
    return ET.fromstring(xml)

def handle_visible(nodes, seed):
    for node in nodes:
        for value in (node.get("text"), node.get("content-desc")):
            if value and value.strip().lstrip("@").lower() == seed:
                return True
    return False

def profile_follow_state(nodes, upper_y=820):
    """State of the profile's follow button. Only actionable controls count, so the
    'Following' stats label next to the counts can never be mistaken for a button."""
    for node in nodes:
        actionable = node.get("clickable") == "true" or (node.get("class") or "").endswith("Button")
        if not actionable: continue
        rect = node_rect(node)
        if not rect or rect[1] >= upper_y: continue
        for value in (node.get("text"), node.get("content-desc")):
            if value and value.strip() in PROFILE_STATES: return value.strip()
    return "unknown"

def follower_rows(root, seed):
    """Rows of the follower list: smallest container holding exactly one row button and a handle."""
    best = {}
    for node in root.iter("node"):
        cls = node.get("class") or ""
        if not cls.endswith(CONTAINER_SUFFIXES): continue
        rect = node_rect(node)
        if not rect: continue
        buttons, texts = [], []
        for child in node.iter("node"):
            text = (child.get("text") or "").strip()
            child_rect = node_rect(child)
            if not text or not child_rect: continue
            if text in ROW_BUTTONS: buttons.append((child_rect, text))
            elif text not in ROW_BADGES: texts.append((child_rect, text))
        if len(buttons) != 1 or not texts: continue
        handles = [(r, t) for r, t in texts if HANDLE.fullmatch(t.lstrip("@").lower())]
        if not handles: continue
        area = (rect[2] - rect[0]) * (rect[3] - rect[1])
        key = buttons[0][0]
        if key not in best or best[key][0] > area:
            best[key] = (area, rect, texts, handles)
    rows = []
    for area, rect, texts, handles in sorted(best.values(), key=lambda item: item[1][1]):
        handles.sort(key=lambda item: item[0][1])
        username = handles[-1][1].lstrip("@").lower()
        if username == seed: continue
        above = [t for r, t in sorted(texts, key=lambda item: item[0][1]) if r[1] < handles[-1][0][1] and t.lstrip("@").lower() != username]
        rows.append({"username": username, "displayName": above[0] if above else None, "y": rect[1]})
    return rows

def followers_control(nodes, upper_y=820):
    """The Followers stat control: a plain label, or a combined count label, above the video grid."""
    for node in nodes:
        for value in (node.get("text"), node.get("content-desc")):
            if value and re.fullmatch(r"(?:\S+\s+)?Followers(?:\s+\S+)?", value.strip()):
                rect = node_rect(node)
                if rect and rect[1] < upper_y: return node
    return None

def open_profile(device_id, seed):
    # Deliver the link from the launcher so TikTok routes it the same way every time
    # instead of pushing a second profile page over whatever it was showing.
    adb(device_id, "shell", "input", "keyevent", "KEYCODE_HOME")
    time.sleep(2)
    adb(device_id, "shell", "am", "start", "-W", "-a", "android.intent.action.VIEW",
        "-d", f"https://www.tiktok.com/@{seed}", "-p", TIKTOK_PACKAGE, timeout=30)
    time.sleep(6)
    dismiss_known_prompts(device_id)
    deadline = time.monotonic() + 25
    while time.monotonic() < deadline:
        try:
            nodes = dump_nodes(device_id)
            if handle_visible(nodes, seed): return nodes
        except Exception:
            pass
        time.sleep(2)
    raise RuntimeError(f"TikTok did not open the @{seed} profile.")

def scrape_followers(device_id, seed, limit, max_scrolls):
    require(device_id in SERIALS, "Device is not an approved TikTok execution slot.")
    require(HANDLE.fullmatch(seed) is not None, "TikTok seed handle is invalid.")
    require(isinstance(limit, int) and 1 <= limit <= 500, "Follower limit must be between 1 and 500.")
    require(isinstance(max_scrolls, int) and 1 <= max_scrolls <= 100, "Scroll limit must be between 1 and 100.")
    try:
        return _scrape_followers(device_id, seed, limit, max_scrolls)
    finally:
        # Always leave the app in the background so the next run starts from the
        # launcher and no follower list or profile page is left on screen.
        try: adb(device_id, "shell", "input", "keyevent", "KEYCODE_HOME")
        except Exception: pass

def _scrape_followers(device_id, seed, limit, max_scrolls):
    nodes = open_profile(device_id, seed)
    # The handle renders before the stats row; wait for the Followers label itself.
    label = None
    deadline = time.monotonic() + 20
    while label is None and time.monotonic() < deadline:
        try:
            nodes = dump_nodes(device_id)
            label = followers_control(nodes)
        except Exception:
            pass
        if label is None: time.sleep(2)
    require(label is not None, "TikTok profile did not expose a Followers control.")
    state_before = profile_follow_state(nodes)
    tap(device_id, label)
    time.sleep(4)
    dismiss_known_prompts(device_id)
    found, order, samples = {}, [], []
    scrolls = screens = stagnant = 0
    exhausted = False
    while len(order) < limit:
        root = dump_root(device_id)
        screens += 1
        require(followers_control(list(root.iter("node")), upper_y=400) is not None, "TikTok left the Followers list unexpectedly.")
        fresh = 0
        for row in follower_rows(root, seed):
            if row["username"] in found: continue
            found[row["username"]] = row["displayName"]
            order.append(row["username"])
            fresh += 1
            if len(samples) < 3: samples.append({"username": row["username"], "displayName": row["displayName"]})
            if len(order) >= limit: break
        stagnant = stagnant + 1 if fresh == 0 else 0
        if len(order) >= limit: break
        if stagnant >= 2 or scrolls >= max_scrolls:
            exhausted = stagnant >= 2
            break
        adb(device_id, "shell", "input", "swipe", 360, 1000, 360, 420, 500)
        scrolls += 1
        time.sleep(2)
    screenshot = adb(device_id, "exec-out", "screencap", "-p", timeout=20, binary=True)
    adb(device_id, "shell", "input", "keyevent", "KEYCODE_BACK"); time.sleep(3)
    state_after = "unknown"
    for _ in range(3):
        try:
            nodes = dump_nodes(device_id)
            if handle_visible(nodes, seed):
                state_after = profile_follow_state(nodes); break
        except Exception:
            pass
        time.sleep(2)
    return {"seedUsername": seed, "deviceId": device_id,
        "followers": [{"username": name, "displayName": found[name]} for name in order],
        "scrolls": scrolls, "screens": screens, "exhausted": exhausted,
        "followStateBefore": state_before, "followStateAfter": state_after,
        "sideEffects": "none", "sampleRows": samples,
        "screenshotSha256": hashlib.sha256(screenshot).hexdigest()}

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
            elif data.get("action") == "followers":
                require(set(data) == {"action", "deviceId", "seedUsername", "limit", "maxScrolls"},
                  "Unexpected native TikTok follower fields.")
                response = {"ok": True, "result": scrape_followers(data["deviceId"], str(data["seedUsername"]),
                  data["limit"], data["maxScrolls"])}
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
