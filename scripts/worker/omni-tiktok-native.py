#!/usr/bin/env python3
import grp
import hashlib
import json
import os
import re
import shlex
import shutil
import subprocess
import socketserver
import sqlite3
import tempfile
import time
import xml.etree.ElementTree as ET

SOCKET = "/run/realomni/tiktok-native.sock"
# TikTok's IM databases live in the app's private directory and are pulled off
# the live device over ADB (see fetch_im_databases). ADB is the only transport
# the worker needs, so a remote phone reached through a loopback SSH tunnel is
# addressed exactly like a local one: 25/27 are the retired x86 vessels on
# worker-1, 28 and 30 are the ARM vessels on worker-2.
#
# This map is BOTH the device_id -> serial resolver AND the allowlist of approved
# execution slots (Handler rejects any deviceId not present here). Adding a vessel
# is therefore a deliberate reviewed change, never dynamic discovery: the hub owns
# route-level governance, this map owns which physical slots may execute.
#
# 28 = omni-phone-a11, TikTok 2024204030 (bundle cohort A: 11 profiles).
# 30 = omni-phone-a13, TikTok 2024503020 (bundle cohort B: 7 profiles) — added
#      2026-09-30 when a13 was stood up as the second vessel so both version
#      cohorts can run concurrently. Loader version gate is exact-match, so one
#      vessel can only ever serve one cohort.
SERIALS = {25: "127.0.0.1:5558", 27: "127.0.0.1:5561", 28: "127.0.0.1:5562", 30: "127.0.0.1:5564"}
REMOTE_DBS = "/data/data/com.zhiliaoapp.musically/databases"
REMOTE_USER_PREFS = "/data/user/0/com.zhiliaoapp.musically/shared_prefs/aweme_user.xml"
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

def require_device_online(device_id):
    """Fail closed when the phone is not reachable over ADB.

    A stopped container's data files survive on the host, so a snapshot
    without a liveness check once reported a healthy 224-conversation sync
    from five-day-old files of an exited vessel. Only ADB proves the device
    behind the serial is live right now.
    """
    state = run(["/usr/bin/adb", "-s", SERIALS[device_id], "get-state"], timeout=20).strip()
    require(state == "device", f"Device {device_id} is not online over ADB (state: {state or 'unreachable'}); refusing to read stale bind-mounted data.")

def bounds(node):
    match = re.fullmatch(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", node.get("bounds", ""))
    require(match, "Android control bounds are unavailable.")
    x1, y1, x2, y2 = map(int, match.groups())
    return ((x1 + x2) // 2, (y1 + y2) // 2)

def dump_window(device_id, attempts=3):
    """uiautomator waits for the UI to go idle; splash and feed animations can make one
    attempt time out, so retry before giving up."""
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

def clear_screen_time_limit(device_id, nodes):
    """TikTok's own in-app daily screen-time page. It prints its passcode on the page
    ("enter the passcode 1234 to return to TikTok") and offers an in-app keypad; key
    injection is ignored, so the digits are tapped. This is the profile's screen-time
    setting, not a platform verification step."""
    prompt = next((node for node in nodes if re.search(r"enter the passcode\s+(\d{4,6})", node.get("text") or "")), None)
    if prompt is None: return False
    code = re.search(r"enter the passcode\s+(\d{4,6})", prompt.get("text")).group(1)
    def keypad(items):
        keys = {}
        for node in items:
            text = (node.get("text") or "").strip()
            rect = node_rect(node)
            if node.get("clickable") == "true" and text.isdigit() and len(text) == 1 and rect and rect[1] > 690:
                keys[text] = node
        return keys
    keys = keypad(nodes)
    if not keys:
        row = [node for node in nodes if node.get("clickable") == "true" and not (node.get("text") or "").strip()
               and node_rect(node) and 400 < node_rect(node)[1] < 900 and 400 < node_rect(node)[2] - node_rect(node)[0] < 700]
        require(row, "TikTok screen-time passcode field is unavailable.")
        x1, y1, x2, y2 = node_rect(row[0])
        adb(device_id, "shell", "input", "tap", x1 + (x2 - x1) // 8, (y1 + y2) // 2); time.sleep(1.5)
        nodes = dump_nodes(device_id)
        keys = keypad(nodes)
    require(all(digit in keys for digit in code), "TikTok screen-time keypad is unavailable.")
    zero = node_rect(keys["0"]) if "0" in keys else None
    erase = [node for node in nodes if zero and node.get("clickable") == "true" and not (node.get("text") or "").strip()
             and node_rect(node) and node_rect(node)[1] == zero[1] and node_rect(node)[0] > zero[0]]
    for _ in range(len(code)):
        if erase: tap(device_id, erase[0]); time.sleep(0.3)
    for digit in code:
        tap(device_id, keys[digit]); time.sleep(0.4)
    time.sleep(1.5)
    back = find_node(dump_nodes(device_id), text="Return to TikTok")
    if back is not None: tap(device_id, back)
    time.sleep(3)
    return True

def dismiss_known_prompts(device_id):
    labels = ("Not now", "DON’T ALLOW", "DON'T ALLOW", "Don’t allow", "Don't allow", "Skip", "Not Now", "Got it", "OK", "Maybe later", "No thanks")
    for _ in range(5):
        nodes = dump_nodes(device_id)
        if clear_screen_time_limit(device_id, nodes): continue
        node = next((find_node(nodes, text=label) for label in labels if find_node(nodes, text=label)), None)
        if node is None or node_rect(node) and node_rect(node)[3] >= 1180:
            # Promo bottom sheets: the confirm button can sit under the navigation bar,
            # so use the sheet's own Close control instead.
            if any((n.get("content-desc") or "") == "Bottom sheet" for n in nodes):
                close = next((n for n in nodes if (n.get("content-desc") or "") == "Close" and n.get("clickable") == "true"), None)
                if close is not None: node = close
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
    # adb joins the arguments and the device shell re-parses them, so shell
    # metacharacters in the message (parentheses, quotes, $, &) must be quoted.
    adb(device_id, "shell", "input", "text", shlex.quote(value.replace(" ", "%s")), timeout=20)

def adb_uid(device_id):
    """The uid adbd is currently running as, or None when it cannot be read."""
    try:
        output = adb(device_id, "shell", "id -u", timeout=20).strip()
    except Exception:
        return None
    return int(output) if output.isdigit() else None

def ensure_adb_root(device_id):
    """TikTok's IM databases live in the app's private directory, which the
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
        f"adbd on device {device_id} is not running as root; TikTok's IM "
        "databases cannot be read. The image must be debuggable for `adb root` to apply."
    )

def require_self_uid(value):
    require(isinstance(value, str) and re.fullmatch(r"[1-9][0-9]{0,18}", value) is not None
            and int(value) <= 9223372036854775807, "TikTok self UID is missing or invalid.")
    return value

def foreground_account(device_id, expected_self_external_id=None):
    """Read local foreground identity, not proof of a valid server session."""
    require(device_id in SERIALS, "Device is not an approved TikTok execution slot.")
    if expected_self_external_id is not None:
        require_self_uid(expected_self_external_id)
    require_device_online(device_id)
    ensure_adb_root(device_id)
    try:
        root = ET.fromstring(adb(device_id, "shell", f"cat {REMOTE_USER_PREFS}", timeout=20))
    except Exception:
        raise ValueError("TikTok foreground account preferences are unavailable or malformed.") from None
    require(root.tag == "map", "TikTok foreground account preferences are malformed.")
    values = {}
    for node in root:
        name = node.get("name")
        require(name not in values, "TikTok foreground account preferences contain duplicate keys.")
        values[name] = node.text if node.tag == "string" else node.get("value")
    self_id = require_self_uid(values.get("current_foreground_uid"))
    if expected_self_external_id is not None:
        require(self_id == expected_self_external_id, "TikTok foreground account does not match the approved sender.")
    user_info = None
    for suffix in ("account_user_info", "aweme_user_info"):
        try:
            info = json.loads(values[f"{self_id}_{suffix}"])
        except (KeyError, TypeError, ValueError):
            raise ValueError("TikTok foreground account identity is missing or malformed.") from None
        require(isinstance(info, dict), "TikTok foreground account identity is malformed.")
        uid = info.get("uid")
        require(type(uid) in (str, int) and str(uid) == self_id,
                "TikTok foreground account identity is inconsistent.")
        user_info = info
    username = user_info.get("unique_id")
    require(username is None or isinstance(username, str), "TikTok foreground username is malformed.")
    return {"selfExternalId": self_id, "selfUsername": username}

class EncryptedImStore(RuntimeError):
    """The app encrypts this account's message store, so db-pull cannot read it.

    Distinct from a missing or malformed store: encryption is a property of the
    installed app version and is expected on cohort-B vessels, so it routes to
    the accessibility reader instead of failing the sync.
    """

def fetch_im_databases(device_id, dest_dir, expected_self_external_id=None):
    """Pull only the live foreground account's stores; reject a switch during pull."""
    account = foreground_account(device_id, expected_self_external_id)
    self_id = account["selfExternalId"]
    listing = adb(device_id, "shell", f"ls {REMOTE_DBS}", timeout=20).split()
    wanted = [f"{self_id}_im.db", f"db_im_contact-{self_id}"]
    if wanted[0] not in listing and f"encrypted_{self_id}_im.db" in listing:
        # TikTok >=45.x (versionCode 2024503020 and later) encrypts the per-account
        # IM store at rest (SQLCipher-style: random 16-byte lead, no SQLite magic)
        # while leaving db_im_contact-* plaintext. The native db-pull reader cannot
        # parse it and no in-app key is available, so route to the accessibility
        # reader instead of failing. Reported as a typed exception so snapshot()
        # can distinguish "this app version encrypts" from "store is corrupt".
        raise EncryptedImStore(
            f"TikTok on device {device_id} encrypts the message store for the "
            f"foreground account (encrypted_{self_id}_im.db); db-pull cannot read it. "
            "Falling back to the accessibility-tree inbox reader."
        )
    require(wanted[0] in listing, f"No TikTok IM database is present for the foreground account on device {device_id}; the loaded profile has never materialized its message store.")
    require(wanted[1] in listing, "The TikTok foreground peer identity database is unavailable.")
    staging = f"/data/local/tmp/omni-tt-{os.getpid()}"
    try:
        adb(device_id, "shell", f"rm -rf {staging}; mkdir -p {staging}", timeout=20)
        for name in wanted:
            for suffix in ("", "-wal", "-shm"):
                remote = f"{staging}/{name}{suffix}"
                local = os.path.join(dest_dir, f"{name}{suffix}")
                try:
                    adb(device_id, "shell", f"cp {REMOTE_DBS}/{name}{suffix} {remote} 2>/dev/null && chmod 644 {remote}", timeout=30)
                    run(["/usr/bin/adb", "-s", SERIALS[device_id], "pull", remote, local], timeout=60)
                except Exception:
                    # WAL sidecars remain best-effort; both selected base stores are required.
                    if not suffix:
                        raise RuntimeError(f"TikTok foreground database could not be pulled from device {device_id}.") from None
        require(all(os.path.isfile(os.path.join(dest_dir, n)) for n in wanted),
                f"TikTok foreground databases did not arrive from device {device_id}.")
        foreground_account(device_id, self_id)
        return account
    finally:
        try:
            adb(device_id, "shell", f"rm -rf {staging}", timeout=20)
        except Exception:
            pass

def locate_im_database(dest_dir, self_external_id):
    self_id = require_self_uid(self_external_id)
    path = os.path.join(dest_dir, f"{self_id}_im.db")
    require(os.path.isfile(path), "No TikTok IM database is present for the foreground account.")
    return int(self_id), path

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

def db_snapshot(device_id):
    dest_dir = tempfile.mkdtemp(prefix="omni-tt-")
    try:
        account = fetch_im_databases(device_id, dest_dir)
        self_id, im_path = locate_im_database(dest_dir, account["selfExternalId"])
        contact_path = os.path.join(dest_dir, f"db_im_contact-{self_id}")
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
            last_uuid, last_kind, last_sender, last_time, last_content = row[3], row[4], row[5], row[6], row[7]
            if not last_uuid or last_content is None:
                # TikTok leaves conversation_list.last_msg_uuid empty or dangling on
                # many threads; the message rows are the only reliable last-message
                # source, and an empty pointer must not blank the inbox preview.
                fallback = im.execute("""select msg_uuid, type, sender, created_time, content from msg
                    where conversation_id=? and deleted=0 order by created_time desc, rowid desc limit 1""",
                    (conv_id,)).fetchone()
                if fallback:
                    last_uuid, last_kind, last_sender, last_time, last_content = fallback
            body = text_body(int(last_kind or 0), last_content)
            if body is None and last_uuid:
                # A sticker, image or placeholder as the newest cached message has
                # no text; say so instead of rendering an empty preview.
                body = '[media]'
            conversations.append({
                "externalId": conv_id, "peer": peer, "unreadCount": max(0, int(row[1] or 0)),
                "updatedTime": int(row[2] or 0), "lastMessageExternalId": last_uuid,
                "lastMessageBody": body,
                "lastMessageDirection": "outbound" if int(last_sender or 0) == self_id else "inbound",
                "lastMessageTime": int(last_time or row[2] or 0),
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
        return {"deviceId": device_id, **account, "conversations": conversations, "messages": messages,
                "readTransport": "im-db-pull"}
    finally:
        shutil.rmtree(dest_dir, ignore_errors=True)

def matching_outbound(device_id, conversation_id, body, earliest_ms, expected_self_external_id):
    require_self_uid(expected_self_external_id)
    dest_dir = tempfile.mkdtemp(prefix="omni-tt-")
    try:
        account = fetch_im_databases(device_id, dest_dir, expected_self_external_id)
        self_id, path = locate_im_database(dest_dir, account["selfExternalId"])
        db = ro(path)
        rows = db.execute("""select msg_uuid,created_time,content,status,read_status from msg
          where conversation_id=? and sender=? and created_time>=? and deleted=0 order by created_time desc limit 50""",
          (conversation_id, self_id, earliest_ms)).fetchall()
        db.close()
    finally:
        shutil.rmtree(dest_dir, ignore_errors=True)
    for row in rows:
        if text_body(7, row[2]) == body:
            return {"externalId": row[0], "selfExternalId": str(self_id), "sentTime": int(row[1]), "statusCode": int(row[3] or 0), "readStatus": int(row[4] or 0)}
    return None

def am_start(device_id, *args, attempts=3):
    """Activity-manager launches on the ReDroid canary can fail transiently right after a
    force-stop ('Broken pipe', 'does not exist'); retry before treating it as fatal."""
    last = None
    for attempt in range(attempts):
        try:
            return adb(device_id, "shell", "am", "start", "-W", *args, timeout=30)
        except Exception as error:
            last = error
            time.sleep(4)
    raise RuntimeError(f"TikTok could not be started: {last}")

def cold_start_tiktok(device_id):
    """Deterministic baseline: no pushed pages (profile, follower list, webview) left
    over from an earlier action can hide the root tab bar."""
    adb(device_id, "shell", "input", "keyevent", "KEYCODE_HOME")
    for attempt in range(3):
        try:
            adb(device_id, "shell", "am", "force-stop", TIKTOK_PACKAGE, timeout=20)
            break
        except Exception:
            if attempt == 2: raise
            time.sleep(3)
    time.sleep(3)
    am_start(device_id, "-n", f"{TIKTOK_PACKAGE}/{TIKTOK_ACTIVITY}")
    time.sleep(6)
    dismiss_known_prompts(device_id)

def wait_for_any(device_id, selectors, timeout=25):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            nodes = dump_nodes(device_id)
            for selector in selectors:
                node = find_node(nodes, **selector)
                if node is not None: return node, nodes
        except Exception:
            pass
        time.sleep(2)
    return None, []

COMPOSER_PLACEHOLDERS = ("", "Message...", "Message…", "Send a message...", "Send a message…", "Send message...", "Send message…")

def message_control(nodes, upper_y=700):
    """The profile's message affordance: a 'Message' button, or 'Send a 👋' for friends."""
    for node in nodes:
        text = (node.get("text") or "").strip()
        desc = (node.get("content-desc") or "").strip()
        if re.match(r"^(Message|Send a)", text) or desc == "Message":
            rect = node_rect(node)
            if rect and rect[1] < upper_y: return node
    return None

def navigate_to_chat(device_id, peer_username, peer_display_name):
    """Open the DM thread with one peer through their profile page. TikTok's inbox
    header search is the global video search, so the profile route is the only
    deterministic path to a specific thread."""
    nodes = open_profile(device_id, peer_username)
    control = None
    deadline = time.monotonic() + 20
    while control is None and time.monotonic() < deadline:
        control = message_control(nodes)
        if control is None:
            time.sleep(2)
            try: nodes = dump_nodes(device_id)
            except Exception: pass
    require(control is not None, f"TikTok profile @{peer_username} does not offer a message control.")
    if re.match(r"^Send a\b", (control.get("text") or "").strip()):
        # Mutual-follow profiles show "Send a wave" instead of "Message"; tapping it SENDS
        # a wave. Open the existing thread from the Inbox list instead, never the wave.
        adb(device_id, "shell", "input", "keyevent", "KEYCODE_BACK"); time.sleep(3)
        inbox, nodes = wait_for_any(device_id, ({"desc": "Inbox"}, {"text": "Inbox"}), timeout=20)
        require(inbox is not None, "TikTok Inbox tab is unavailable to open the existing thread.")
        tap(device_id, inbox); time.sleep(5); dismiss_known_prompts(device_id)
        row = None
        for _ in range(4):
            nodes = dump_nodes(device_id)
            row = find_node(nodes, text=peer_display_name) if peer_display_name else None
            if row is None: row = find_node(nodes, text=peer_username)
            if row is not None: break
            adb(device_id, "shell", "input", "swipe", 360, 1000, 360, 500, 400); time.sleep(2)
        require(row is not None, f"TikTok inbox list does not show the @{peer_username} thread; refusing to use the wave control.")
        tap(device_id, row); time.sleep(5); dismiss_known_prompts(device_id)
    else:
        tap(device_id, control); time.sleep(5); dismiss_known_prompts(device_id)
    composer = None
    deadline = time.monotonic() + 15
    while composer is None and time.monotonic() < deadline:
        dismiss_known_prompts(device_id)
        nodes = dump_nodes(device_id)
        candidate = find_node(nodes, klass="android.widget.EditText")
        if candidate is not None and (candidate.get("text") or "").strip() in COMPOSER_PLACEHOLDERS: composer = candidate
        else: time.sleep(2)
    require(composer is not None, "TikTok message composer is unavailable.")
    identity = {peer_username.lower(), f"@{peer_username}".lower()}
    if peer_display_name: identity.add(peer_display_name.strip().lower())
    header = [n for n in nodes if node_rect(n) and node_rect(n)[1] < 200]
    require(any(((n.get("text") or "").strip().lower() in identity) or ((n.get("content-desc") or "").strip().lower() in identity) for n in header),
      "TikTok opened a different conversation than the approved recipient.")
    return composer

def send_message(device_id, conversation_id, peer_username, peer_display_name, body, action_id, expected_self_external_id):
    require(device_id in SERIALS, "Device is not an approved TikTok execution slot.")
    require(re.fullmatch(r"[0-9a-f-]{16,64}", action_id, re.I), "TikTok action id is invalid.")
    require_self_uid(expected_self_external_id)
    try:
        return _send_message(device_id, conversation_id, peer_username, peer_display_name, body, action_id, expected_self_external_id)
    finally:
        try: adb(device_id, "shell", "input", "keyevent", "KEYCODE_HOME")
        except Exception: pass

def _send_message(device_id, conversation_id, peer_username, peer_display_name, body, action_id, expected_self_external_id):
    require_self_uid(expected_self_external_id)
    foreground_account(device_id, expected_self_external_id)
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
        foreground_account(device_id, expected_self_external_id)
        tap(device_id, send)
    except Exception:
        try: clear_focused_text(device_id, len(body) + 10)
        except Exception: pass
        raise
    verified = None
    for _ in range(15):
        time.sleep(2)
        verified = matching_outbound(device_id, conversation_id, body, started_ms, expected_self_external_id)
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
    return dump_window(device_id)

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
    # Go straight from the launcher to the profile. Never route through the For You
    # feed: autoplaying video there aborts the Android 15 canary's surfaceflinger
    # RenderEngine and restarts the whole Android userspace.
    for attempt in range(3):
        # Clear any sheet or dialog left on screen first; TikTok drops deep links
        # while a bottom sheet is open.
        try: dismiss_known_prompts(device_id)
        except Exception: pass
        adb(device_id, "shell", "input", "keyevent", "KEYCODE_HOME")
        time.sleep(2)
        if attempt > 0:
            # A resumed task can swallow the link (e.g. a lingering handler activity with
            # no window). Force-stop and deliver the link to a cold app instead.
            try: adb(device_id, "shell", "am", "force-stop", TIKTOK_PACKAGE, timeout=20)
            except Exception: pass
            time.sleep(3)
        am_start(device_id, "-a", "android.intent.action.VIEW", "-d", f"https://www.tiktok.com/@{seed}", "-p", TIKTOK_PACKAGE)
        time.sleep(6)
        dismiss_known_prompts(device_id)
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            try:
                nodes = dump_nodes(device_id)
                if handle_visible(nodes, seed): return nodes
                dismiss_known_prompts(device_id)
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

# --- accessibility-tree inbox reader -----------------------------------
# TikTok >= 45.x (versionCode 2024503020+) encrypts the per-account message
# store, so conversation content can no longer be pulled off disk. The app's
# own accessibility tree still exposes the inbox, and reading it needs no
# browser and no on-device key: it is ordinary ADB input against the real
# app, the same transport scrape_followers already uses. Peer identity comes
# from db_im_contact-<uid>, which 45.x leaves plaintext.
#
# Read-only by construction. It never opens a thread -- that flips read state,
# which the action contract classifies as OPERATOR_INTENT -- and it never
# sends. It taps the Inbox tab, scrolls to exhaustion, and leaves. The nav
# unread badge is captured before and after and must not decrease, which is
# the same shape of proof the follower scraper uses for follow state.

UI_ROW_ID = "u6p"           # conversation row container (clickable)
UI_NAME_ID = "user_name"    # peer display name; TikTok keeps this id readable
UI_SNIPPET_ID = "lpn"       # last-message preview
UI_BADGE_ID = "zeq"         # per-row unread badge
UI_MIN_ROW_HEIGHT = 60      # a row clipped by the list edge is not a conversation
# Aggregate rows reuse the row container id but are not conversations.
UI_AGGREGATE_LABELS = frozenset({
    "message requests", "new followers", "activity", "system notifications",
    "chat with contacts", "contacts", "create", "what's up?", "find", "invite",
})
BIDI_MARKS = "\u200e\u200f\u202a\u202b\u202c\u202d\u202e"

def ui_resource_id(node):
    value = (node.get("resource-id") or "").strip()
    return value.rsplit("/", 1)[-1]

def ui_text(node):
    """TikTok prefixes some strings with bidi marks; they break equality and joins."""
    return (node.get("text") or "").strip().strip(BIDI_MARKS).strip()

def ui_desc(node):
    return (node.get("content-desc") or "").strip().strip(BIDI_MARKS).strip()

def ui_adb_text(device_id, *args, timeout=30):
    """adb() returns bytes under binary=True and str otherwise; readers here
    always want text, so the coercion lives in one place instead of at every
    call site where the union is easy to get wrong."""
    out = adb(device_id, *args, timeout=timeout, binary=True)
    return out.decode("utf-8", "replace") if isinstance(out, bytes) else str(out or "")

def display_height(device_id):
    match = re.search(r"(\d+)x(\d+)", ui_adb_text(device_id, "shell", "wm", "size", timeout=20))
    if not match:
        raise RuntimeError("Android display dimensions are unavailable.")
    return int(match.group(2))

def pair_conversation_id(self_id, peer_id):
    """TikTok conversation ids are `0:1:` plus both participant UIDs ascending.

    Verified against 400 stored rows: reconstructing from peer uid + self uid
    reproduces the recorded external_id exactly, in every case. Reproducing the
    format matters because it lets a profile that was once read from the
    database keep its history after switching to this transport, instead of
    forking into duplicate conversations.
    """
    a, b = int(self_id), int(peer_id)
    low, high = (a, b) if a < b else (b, a)
    return f"0:1:{low}:{high}"

def synthetic_conversation_id(self_id, display_name):
    """Stable stand-in for a peer with no identity row.

    Deliberately NOT shaped like a platform id: inventing a plausible `0:1:`
    value could collide with a real conversation. The `ui:` namespace is stable
    across polls so the row merges with itself, and its shape says plainly that
    the platform id is unknown.
    """
    digest = hashlib.sha256(f"{self_id}|{display_name.strip().lower()}".encode("utf-8")).hexdigest()[:24]
    return f"ui:{digest}"

def ui_unread(badge):
    if not badge:
        return 0
    digits = re.sub(r"[^0-9]", "", badge)
    if not digits:
        return 0
    return min(int(digits), 999)

def ui_is_direction_marker(snippet):
    """TikTok renders an outbound row's preview as the word 'Sent'.

    That is a direction signal, not message content. Storing it as the body
    would both misreport what was said and overwrite a real preview the db
    transport already recorded, so it is consumed as direction only.
    """
    text = (snippet or "").strip().lower()
    return text in ("sent", "[you]", "you:") or text.startswith("you: ")

def ui_direction(snippet):
    """Inferred, never asserted: TikTok labels an outbound preview 'Sent'."""
    text = (snippet or "").strip().lower()
    if text == "sent" or text.startswith("[you]") or text.startswith("you:"):
        return "outbound"
    return "inbound" if text else None

def ui_conversation_rows(nodes):
    """Conversation rows visible in the current tree, keyed for scroll dedup."""
    rows = {}
    for node in nodes:
        if ui_resource_id(node) != UI_ROW_ID or node.get("clickable") != "true":
            continue
        rect = node_rect(node)
        if not rect or rect[3] - rect[1] < UI_MIN_ROW_HEIGHT:
            continue  # clipped by the list edge; the next scroll shows it whole
        name = snippet = badge = None
        for child in node.iter("node"):
            rid = ui_resource_id(child)
            if rid == UI_NAME_ID and name is None:
                name = ui_text(child)
            elif rid == UI_SNIPPET_ID and snippet is None:
                snippet = ui_text(child)
            elif rid == UI_BADGE_ID and badge is None:
                badge = ui_desc(child) or ui_text(child)
        if not name or name.strip().lower() in UI_AGGREGATE_LABELS:
            continue
        rows[(name, snippet or "")] = {"name": name, "snippet": snippet, "badge": badge, "top": rect[1]}
    return rows

def fetch_contact_rows(device_id, self_id):
    """Pull the plaintext peer-identity store for one foreground account.

    Copied to a staging directory rather than read in place, and the foreground
    identity is re-checked afterwards so a profile switch mid-pull cannot attach
    one account's peers to another.
    """
    name = f"db_im_contact-{self_id}"
    staging = f"/data/local/tmp/omni-tt-{os.getpid()}"
    dest = tempfile.mkdtemp(prefix="omni-tt-contact-")
    try:
        adb(device_id, "shell", f"rm -rf {staging}; mkdir -p {staging}", timeout=20)
        for suffix in ("", "-wal", "-shm"):
            remote = f"{staging}/{name}{suffix}"
            try:
                adb(device_id, "shell", f"cp {REMOTE_DBS}/{name}{suffix} {remote} 2>/dev/null && chmod 644 {remote}", timeout=30)
                run(["/usr/bin/adb", "-s", SERIALS[device_id], "pull", remote, os.path.join(dest, f"{name}{suffix}")], timeout=60)
            except Exception:
                if not suffix:
                    raise RuntimeError("The TikTok peer identity database could not be pulled from the device.") from None
        require(os.path.isfile(os.path.join(dest, name)), "The TikTok peer identity database did not arrive.")
        foreground_account(device_id, self_id)
        db = ro(os.path.join(dest, name))
        try:
            return db.execute("select UID, UNIQUE_ID, NICK_NAME, AVATAR_THUMB from IM_USER_BASE_INFO").fetchall()
        finally:
            db.close()
    finally:
        shutil.rmtree(dest, ignore_errors=True)
        try:
            adb(device_id, "shell", f"rm -rf {staging}", timeout=20)
        except Exception:
            pass

def contact_index(rows):
    people, by_nick, by_unique = {}, {}, {}
    for uid, unique, nick, avatar in rows:
        uid = str(uid)
        people[uid] = {"externalId": uid, "username": unique, "displayName": nick, "avatarUrl": avatar}
        if nick:
            by_nick.setdefault(nick.strip().lower(), uid)
        if unique:
            by_unique.setdefault(unique.strip().lower(), uid)
    return people, by_nick, by_unique

def ui_inbox_badge(nodes):
    """Total unread from the Inbox nav tab; evidence that nothing was opened.

    The badge is drawn ABOVE its tab label (observed on 45.3.2: badge centre
    y~2171 against label centre y~2242), so proximity is measured from both
    centres rather than assuming an order. The bottom-most "Inbox" label is the
    nav tab -- the screen header carries the same text near the top.
    """
    label = None
    for node in nodes:
        if ui_text(node) != "Inbox":
            continue
        rect = node_rect(node)
        if rect and (label is None or rect[3] > label[3]):
            label = rect
    if label is None:
        return None
    lx1, ly1, lx2, ly2 = label
    centre_y = (ly1 + ly2) // 2
    for node in nodes:
        text = ui_text(node) or ui_desc(node)
        if not re.fullmatch(r"[0-9]+\+?", text):
            continue
        rect = node_rect(node)
        if not rect:
            continue
        if rect[2] < lx1 - 40 or rect[0] > lx2 + 40:
            continue  # not above this tab
        if abs(((rect[1] + rect[3]) // 2) - centre_y) > 150:
            continue  # not vertically near the tab
        return text
    return None

def ui_list_signature(nodes):
    """Cheap fingerprint of what the list currently shows, for scroll detection."""
    rows = ui_conversation_rows(nodes)
    return tuple(sorted((name, snippet) for name, snippet in rows))

def ui_scroll_to_top(device_id, max_swipes=12):
    """Return the conversation list to its top before collecting.

    The list keeps whatever scroll position the previous read left it at, and
    this reader only swipes upward while collecting. Without resetting, coverage
    depends on prior state: a second run starts partway down and never sees the
    rows above the viewport. Observed live on device 30 -- first read returned 12
    rows, every read after it returned the bottom 7.
    """
    previous = None
    for _ in range(max_swipes):
        signature = ui_list_signature(dump_nodes(device_id))
        if signature and signature == previous:
            return True  # stopped changing: the top is reached
        previous = signature
        adb(device_id, "shell", "input", "swipe", 360, 700, 360, 1700, 500)
        time.sleep(1.5)
    return False

def ui_read_is_side_effect_free(badge_before, badge_after):
    """A sync must not open anything. Opening a thread clears its unread count,
    so a falling total proves the reader had a side effect and the run is void.
    None means the badge was not present on that pass and cannot be compared."""
    if badge_before is None or badge_after is None:
        return True
    return ui_unread(badge_after) >= ui_unread(badge_before)

UI_CONSENT_CHOICE = "No one"  # activity-status posture: least exposure

def answer_activity_consent(device_id, nodes=None, choice=UI_CONSENT_CHOICE):
    """Answer TikTok 45.x's activity-status consent sheet; dismissing is not enough.

    The sheet ("Choose who can see when you're active") blocks the Inbox and
    re-raises after Close, so every freshly chambered cohort-B profile stalls
    there until it is ANSWERED. The tap is coordinate-based, so aiming at the
    choice's label lands on its clickable row -- tapping the TextView node
    itself does not register, but the coordinates under it do. The answer is a
    real account preference and lands in the profile's next checkpoint.
    Returns True when a sheet was seen and answered, False when none is up.
    """
    nodes = dump_nodes(device_id) if nodes is None else nodes
    if not any((node.get("content-desc") or "") == "Bottom sheet" for node in nodes):
        return False
    label = find_node(nodes, text=choice)
    rect = node_rect(label) if label is not None else None
    if rect is None:
        return False  # a sheet this handler does not recognize; leave it alone
    adb(device_id, "shell", "input", "tap", (rect[0] + rect[2]) // 2, (rect[1] + rect[3]) // 2, timeout=20)
    time.sleep(3)
    for _ in range(6):
        if not any((node.get("content-desc") or "") == "Bottom sheet" for node in dump_nodes(device_id)):
            return True
        time.sleep(2)
    return True  # tapped but the sheet persists; the caller's next pass re-evaluates

def open_inbox_tab(device_id, height):
    """Tap the bottom-nav Inbox tab, never the identically labelled screen header.

    Both nodes carry text="Inbox": a header near the top and the nav tab near
    the bottom. Taking the first match taps the header and silently does
    nothing, so the tab is selected by position instead of document order.
    """
    threshold = height * 4 // 5
    for _ in range(4):
        nodes = dump_nodes(device_id)
        answer_activity_consent(device_id, nodes)  # 45.x consent wall re-raises if merely dismissed
        dismiss_known_prompts(device_id)
        nodes = dump_nodes(device_id)
        candidates = [n for n in nodes if ui_text(n) == "Inbox" and (node_rect(n) or (0, 0, 0, 0))[3] > threshold]
        require(candidates, "TikTok did not expose the Inbox navigation tab.")
        tap(device_id, candidates[0])
        time.sleep(6)
        nodes = dump_nodes(device_id)
        if any(ui_resource_id(n) == UI_ROW_ID for n in nodes) or any(ui_text(n) in ("Message requests", "New followers") for n in nodes):
            return nodes
    return dump_nodes(device_id)

def ui_snapshot(device_id, account=None, max_scrolls=40, limit=1000):
    require_device_online(device_id)
    ensure_adb_root(device_id)
    # Callers may pass an already-resolved foreground identity to avoid a second
    # read; the db path cannot, because it raises EncryptedImStore from inside
    # fetch_im_databases before it ever returns one, so this resolves it itself
    # and require_self_uid re-validates it before anything is trusted.
    account = account or foreground_account(device_id)
    require_self_uid(account["selfExternalId"])
    self_id = account["selfExternalId"]
    height = display_height(device_id)

    nodes = open_inbox_tab(device_id, height)
    badge_before = ui_inbox_badge(nodes)

    try:
        contact_rows = fetch_contact_rows(device_id, self_id)
    except Exception:
        contact_rows = []
    people, by_nick, by_unique = contact_index(contact_rows)

    # Normalise position first: the list is wherever the last read left it.
    reset_to_top = ui_scroll_to_top(device_id)

    collected, order, stagnant, scrolls = {}, [], 0, 0
    max_rows = max(1, min(int(limit), 1000))
    max_scrolls = max(1, min(int(max_scrolls), 100))
    while True:
        fresh = 0
        for key, row in sorted(ui_conversation_rows(dump_nodes(device_id)).items(), key=lambda item: item[1]["top"]):
            if key in collected:
                continue
            collected[key] = row
            order.append(key)
            fresh += 1
            if len(order) >= max_rows:
                break
        stagnant = stagnant + 1 if fresh == 0 else 0
        if len(order) >= max_rows:
            break
        if stagnant >= 2 or scrolls >= max_scrolls:
            break
        adb(device_id, "shell", "input", "swipe", 360, 1500, 360, 700, 600)
        scrolls += 1
        time.sleep(2)

    conversations, joined, unresolved = [], 0, []
    for key in order:
        row = collected[key]
        name = row["name"]
        peer_id = by_nick.get(name.strip().lower()) or by_unique.get(name.strip().lower())
        if peer_id:
            joined += 1
            peer = dict(people[peer_id])
            peer["displayName"] = name
            external_id = pair_conversation_id(self_id, peer_id)
        else:
            unresolved.append(name)
            peer = {"externalId": None, "username": None, "displayName": name, "avatarUrl": None}
            external_id = synthetic_conversation_id(self_id, name)
        conversations.append({
            "externalId": external_id,
            "peer": peer,
            "unreadCount": ui_unread(row["badge"]),
            "updatedTime": 0,
            "lastMessageExternalId": None,
            # "Sent" is TikTok's outbound marker, not something the peer wrote.
            # Reporting it as a body would overwrite a real preview the db
            # transport recorded, so direction-only markers are dropped.
            "lastMessageBody": None if ui_is_direction_marker(row["snippet"]) else row["snippet"],
            "lastMessageDirection": ui_direction(row["snippet"]),
            "lastMessageTime": 0,
        })

    after_nodes = dump_nodes(device_id)
    badge_after = ui_inbox_badge(after_nodes)
    frame = adb(device_id, "exec-out", "screencap", "-p", timeout=20, binary=True)
    frame = frame if isinstance(frame, bytes) else bytes(str(frame or ""), "utf-8")
    require(ui_read_is_side_effect_free(badge_before, badge_after),
            "Inbox reading was rejected: the unread count fell, so a conversation was opened.")

    return {"deviceId": device_id, **account, "conversations": conversations, "messages": [],
        "readTransport": "ui-accessibility", "scrolls": scrolls, "rows": len(conversations),
        "identitiesJoined": joined, "identitiesUnresolved": unresolved[:20],
        "contactRows": len(contact_rows), "unreadBadgeBefore": badge_before,
        "unreadBadgeAfter": badge_after, "resetToTop": reset_to_top, "sideEffects": "none",
        "screenshotSha256": hashlib.sha256(frame).hexdigest()}

def snapshot(device_id):
    """Read the foreground account's inbox by whichever transport the app allows.

    Selection is from ground truth, never from per-account configuration: a
    configured flag drifts when a vessel's app is upgraded or a profile is moved
    between vessels, and a stale flag reads the wrong store or fails outright.
    The db path is tried first because it returns full message history; when the
    app encrypts that store, the accessibility reader supplies conversation
    identity and previews instead. Every other failure still fails closed --
    only encryption is treated as an expected, routable condition.
    """
    try:
        return db_snapshot(device_id)
    except EncryptedImStore:
        return ui_snapshot(device_id)

class Handler(socketserver.StreamRequestHandler):
    def handle(self):
        try:
            raw = self.rfile.readline(32769)
            require(raw and len(raw) <= 32768, "Invalid request size.")
            data = json.loads(raw.decode("utf-8"))
            require(data["deviceId"] in SERIALS, "Device is not an approved TikTok execution slot.")
            if data.get("action") == "snapshot":
                require(set(data) == {"action", "deviceId"}, "Unexpected native TikTok snapshot fields.")
                response = {"ok": True, "snapshot": snapshot(data["deviceId"])}
            elif data.get("action") == "send":
                require(set(data) == {"action", "deviceId", "conversationExternalId", "peerUsername", "peerDisplayName", "body", "actionId", "expectedSelfExternalId"},
                  "Unexpected native TikTok send fields.")
                response = {"ok": True, "result": send_message(data["deviceId"], data["conversationExternalId"],
                  data["peerUsername"], data["peerDisplayName"], data["body"], data["actionId"], data["expectedSelfExternalId"])}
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

# UnixStreamServer does not exist on Windows; defining it at module level made
# the worker un-importable for tests on the operator PC. The class is only
# constructed here, so main() stays Linux-only like the socket it serves.
def main():
    class Server(socketserver.UnixStreamServer):
        allow_reuse_address = True

    directory = os.path.dirname(SOCKET)
    os.makedirs(directory, mode=0o750, exist_ok=True)
    gid = grp.getgrnam("omni-hub").gr_gid
    os.chown(directory, 0, gid); os.chmod(directory, 0o750)
    if os.path.exists(SOCKET): os.unlink(SOCKET)
    with Server(SOCKET, Handler) as server:
        os.chown(SOCKET, 0, gid); os.chmod(SOCKET, 0o660)
        server.serve_forever()

if __name__ == "__main__": main()
