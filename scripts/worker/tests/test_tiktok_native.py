"""Fail-closed TikTok foreground identity tests using synthetic SQLite and ADB.

The transport mock supplies only local fixtures; no device or real send is used.
Preferences describe local identity, not proof of an authenticated server session.
"""
import importlib.util
import io
import json
import os
import shutil
import sqlite3
import sys
import tempfile
import unittest
import xml.etree.ElementTree as ET
from contextlib import contextmanager, ExitStack
from pathlib import Path
from unittest.mock import patch

sys.modules.setdefault('grp', type(sys)('grp'))
HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]


def load(name, relative):
    spec = importlib.util.spec_from_file_location(name, REPO / relative)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


tt = load('omni_tiktok_native', 'scripts/worker/omni-tiktok-native.py')
DEVICE = 25
SELF = '7454145068153963563'
FOREIGN = '7454145068153963564'
NOW = 1726574500
ACTION = '12345678-1234-1234-1234-123456789abc'


def prefs(uid=SELF, *, overrides=None, omit=()):
    values = {
        'current_foreground_uid': uid,
        f'{uid}_account_user_info': json.dumps({'uid': uid}),
        f'{uid}_aweme_user_info': json.dumps({
            'uid': uid, 'unique_id': 'catturd_officiall', 'nickname': 'Local Fixture'}),
    }
    values.update(overrides or {})
    root = ET.Element('map')
    for key, value in values.items():
        if key not in omit:
            ET.SubElement(root, 'string', name=key).text = value
    return ET.tostring(root, encoding='unicode')


def make_im_databases(dest_dir, self_id=SELF, conversations=2, body='hello', dangling_pointer=False,
                      c2_content=None):
    """Create complete account stores, including genuinely empty message stores."""
    with sqlite3.connect(os.path.join(dest_dir, f'{self_id}_im.db')) as im:
        im.executescript("""
          create table conversation_list (conversation_id text, unread_count int,
            updated_time int, last_msg_uuid text);
          create table participant (conversation_id text, user_id int);
          create table msg (msg_uuid text, conversation_id text, type int, sender int,
            created_time int, content text, status int, read_status int, deleted int);
        """)
        for i in range(1, conversations + 1):
            conv, message = f'c{i}', f'm{i}'
            sender = int(self_id) if i == 1 else 999
            text = body if i == 1 else 'hi back'
            im.execute('insert into conversation_list values (?,1,?,?)',
                       (conv, NOW * 1000, '' if dangling_pointer else message))
            im.executemany('insert into participant values (?,?)', [(conv, int(self_id)), (conv, 999)])
            content = c2_content if (i == 2 and c2_content is not None) else json.dumps({'text': text})
            im.execute('insert into msg values (?,?,7,?,?,?,2,0,0)',
                       (message, conv, sender, NOW * 1000, content))
    with sqlite3.connect(os.path.join(dest_dir, f'db_im_contact-{self_id}')) as contact:
        contact.execute('create table IM_USER_BASE_INFO (UID int, UNIQUE_ID text, NICK_NAME text, AVATAR_THUMB text)')
        contact.execute("insert into IM_USER_BASE_INFO values (999,'peeruser','Peer User','u')")


class LocalDevice:
    def __init__(self, directory, documents=None, online=True):
        self.directory = directory
        self.documents = list(documents if documents is not None else [prefs()])
        self.online = online
        self.pulled = []
        self.commands = []

    def run(self, args, **kwargs):
        command = args[3:]
        self.commands.append(command)
        if command == ['get-state']:
            return 'device\n' if self.online else 'offline\n'
        if command == ['shell', 'id -u']:
            return '0\n'
        if command == ['shell', f'cat {tt.REMOTE_USER_PREFS}']:
            document = self.documents.pop(0) if len(self.documents) > 1 else self.documents[0]
            if isinstance(document, Exception):
                raise document
            return document
        if command == ['shell', f'ls {tt.REMOTE_DBS}']:
            return '\n'.join(os.listdir(self.directory))
        if command[0] == 'pull':
            name = command[1].rsplit('/', 1)[-1]
            source = Path(self.directory) / name
            if not source.is_file():
                raise RuntimeError('fixture sidecar absent')
            shutil.copyfile(source, command[2])
            self.pulled.append(name)
            return ''
        if command == ['exec-out', 'screencap', '-p']:
            return b'fixture screenshot'
        if command[0] == 'shell' and (command[1].startswith(('cp ', 'rm -rf ')) or command[1] == 'input'):
            return ''
        raise AssertionError('Unexpected fixture transport command')


@contextmanager
def device(documents=None, online=True):
    with tempfile.TemporaryDirectory() as directory:
        local = LocalDevice(directory, documents, online)
        with patch.object(tt, 'run', side_effect=local.run):
            yield local


class ForegroundAccountTests(unittest.TestCase):
    def test_reads_consistent_local_identity_with_numeric_json_uid(self):
        document = prefs(overrides={f'{SELF}_account_user_info': json.dumps({'uid': int(SELF)})})
        with device([document]):
            self.assertEqual(tt.foreground_account(DEVICE),
                             {'selfExternalId': SELF, 'selfUsername': 'catturd_officiall'})

    def test_rejects_missing_malformed_and_inconsistent_identity_without_leaking_prefs(self):
        secret = 'fixture-private-token'
        documents = [
            '<map><string>' + secret,
            '<not-map/>',
            prefs(omit=('current_foreground_uid',)),
            prefs(omit=(f'{SELF}_account_user_info',)),
            prefs(omit=(f'{SELF}_aweme_user_info',)),
            prefs(overrides={f'{SELF}_account_user_info': secret}),
            prefs(overrides={f'{SELF}_aweme_user_info': '[]'}),
            prefs(overrides={f'{SELF}_account_user_info': json.dumps({'uid': FOREIGN, 'token': secret})}),
            prefs(overrides={f'{SELF}_aweme_user_info': json.dumps({'uid': FOREIGN})}),
            prefs(overrides={f'{SELF}_aweme_user_info': json.dumps({'uid': True})}),
            prefs(overrides={f'{SELF}_aweme_user_info': json.dumps({'uid': SELF, 'unique_id': {}})}),
            prefs().replace('</map>', f'<string name="current_foreground_uid">{FOREIGN}</string></map>'),
            RuntimeError(secret),
        ]
        documents.extend(prefs(uid) for uid in ('', '0', '-1', '01', '../111', '１２３', '123x', '9223372036854775808'))
        for document in documents:
            with self.subTest(case=documents.index(document)), device([document]) as local:
                make_im_databases(local.directory, FOREIGN, 5)
                with self.assertRaises(ValueError) as caught:
                    tt.snapshot(DEVICE)
                self.assertNotIn(secret, str(caught.exception))
                self.assertEqual(local.pulled, [])

    def test_offline_device_rejects_snapshot_without_reading_preferences(self):
        with device(online=False) as local:
            make_im_databases(local.directory)
            with self.assertRaises(ValueError):
                tt.snapshot(DEVICE)
            self.assertEqual(local.commands, [['get-state']])

    def test_root_failure_prevents_private_account_read(self):
        with device() as local, patch.object(tt, 'ensure_adb_root', side_effect=RuntimeError('root unavailable')):
            with self.assertRaises(RuntimeError):
                tt.snapshot(DEVICE)
            self.assertEqual(local.commands, [['get-state']])

    def test_unreachable_device_rejects_snapshot(self):
        with patch.object(tt, 'run', side_effect=RuntimeError('device unreachable')):
            with self.assertRaises(RuntimeError):
                tt.snapshot(DEVICE)


class SnapshotTests(unittest.TestCase):
    def test_foreground_account_wins_over_larger_foreign_database(self):
        with device() as local:
            make_im_databases(local.directory)
            make_im_databases(local.directory, FOREIGN, 8, body='foreign secret')
            result = tt.snapshot(DEVICE)
            self.assertEqual(set(local.pulled), {f'{SELF}_im.db', f'db_im_contact-{SELF}'})
        self.assertEqual(result['selfExternalId'], SELF)
        self.assertEqual(result['selfUsername'], 'catturd_officiall')
        self.assertEqual([c['externalId'] for c in result['conversations']], ['c1', 'c2'])
        c1 = result['conversations'][0]
        self.assertEqual(c1['peer']['username'], 'peeruser')
        self.assertEqual(c1['unreadCount'], 1)
        self.assertEqual(c1['lastMessageBody'], 'hello')
        self.assertEqual(c1['lastMessageDirection'], 'outbound')
        self.assertEqual([(m['body'], m['direction']) for m in result['messages']],
                         [('hello', 'outbound'), ('hi back', 'inbound')])

    def test_empty_foreground_store_is_valid_even_with_populated_foreign_store(self):
        with device() as local:
            make_im_databases(local.directory, conversations=0)
            make_im_databases(local.directory, FOREIGN, 8)
            result = tt.snapshot(DEVICE)
        self.assertEqual(result['selfExternalId'], SELF)
        self.assertEqual(result['conversations'], [])
        self.assertEqual(result['messages'], [])

    def test_stale_conversation_pointer_still_reports_last_message(self):
        # TikTok ships conversation_list rows whose last_msg_uuid is empty or
        # dangling on real devices; the message rows must still drive previews.
        with device() as local:
            make_im_databases(local.directory, dangling_pointer=True)
            result = tt.snapshot(DEVICE)
        by_id = {c['externalId']: c for c in result['conversations']}
        self.assertEqual(by_id['c1']['lastMessageBody'], 'hello')
        self.assertEqual(by_id['c1']['lastMessageExternalId'], 'm1')
        self.assertEqual(by_id['c2']['lastMessageBody'], 'hi back')
        self.assertEqual(by_id['c2']['lastMessageDirection'], 'inbound')

    def test_media_only_last_message_reports_a_media_marker(self):
        with device() as local:
            make_im_databases(local.directory, c2_content='{}')
            result = tt.snapshot(DEVICE)
        by_id = {c['externalId']: c for c in result['conversations']}
        self.assertEqual(by_id['c2']['lastMessageBody'], '[media]')
        self.assertEqual(by_id['c1']['lastMessageBody'], 'hello')

    def test_missing_foreground_store_never_falls_back_to_foreign(self):
        for missing in (f'{SELF}_im.db', f'db_im_contact-{SELF}'):
            with self.subTest(missing=missing), device() as local:
                make_im_databases(local.directory)
                make_im_databases(local.directory, FOREIGN, 8)
                (Path(local.directory) / missing).unlink()
                with self.assertRaises(ValueError):
                    tt.snapshot(DEVICE)
                self.assertEqual(local.pulled, [])

    def test_corrupt_foreground_database_does_not_select_readable_foreign(self):
        with device() as local:
            make_im_databases(local.directory)
            make_im_databases(local.directory, FOREIGN, 8)
            (Path(local.directory) / f'{SELF}_im.db').write_bytes(b'not a database')
            with self.assertRaises(sqlite3.DatabaseError):
                tt.snapshot(DEVICE)

    def test_switch_or_lost_identity_during_pull_rejects_snapshot(self):
        for after in (prefs(FOREIGN), prefs(omit=('current_foreground_uid',)), '<map>'):
            with self.subTest(after=after), device([prefs(), after]) as local:
                make_im_databases(local.directory)
                make_im_databases(local.directory, FOREIGN, 8)
                with self.assertRaises(ValueError):
                    tt.snapshot(DEVICE)


class MatchingOutboundTests(unittest.TestCase):
    def test_verifies_only_approved_sender_even_when_foreign_store_is_larger(self):
        with device() as local:
            make_im_databases(local.directory)
            make_im_databases(local.directory, FOREIGN, 8)
            result = tt.matching_outbound(DEVICE, 'c1', 'hello', NOW * 1000, SELF)
        self.assertEqual(result, {'externalId': 'm1', 'selfExternalId': SELF,
                                 'sentTime': NOW * 1000, 'statusCode': 2, 'readStatus': 0})

    def test_foreign_outbound_cannot_supply_missing_approved_receipt(self):
        with device() as local:
            make_im_databases(local.directory, body='different approved message')
            make_im_databases(local.directory, FOREIGN, 8)
            self.assertIsNone(tt.matching_outbound(DEVICE, 'c1', 'hello', NOW * 1000, SELF))

    def test_rejects_account_mismatch_before_or_after_pull(self):
        for documents in ([prefs(FOREIGN)], [prefs(), prefs(FOREIGN)]):
            with self.subTest(documents=documents), device(documents) as local:
                make_im_databases(local.directory)
                make_im_databases(local.directory, FOREIGN, 8)
                with self.assertRaises(ValueError):
                    tt.matching_outbound(DEVICE, 'c1', 'hello', NOW * 1000, SELF)


@contextmanager
def send_ui():
    composer = ET.Element('node', {'class': 'android.widget.EditText', 'text': 'hello'})
    send = ET.Element('node', {'content-desc': 'Send'})
    with ExitStack() as stack:
        navigate = stack.enter_context(patch.object(tt, 'navigate_to_chat', return_value=composer))
        tap = stack.enter_context(patch.object(tt, 'tap'))
        stack.enter_context(patch.object(tt, 'type_ascii'))
        stack.enter_context(patch.object(tt, 'dump_nodes', return_value=[composer, send]))
        stack.enter_context(patch.object(tt, 'clear_focused_text'))
        stack.enter_context(patch.object(tt.time, 'sleep'))
        stack.enter_context(patch.object(tt.time, 'time', return_value=NOW))
        yield navigate, tap, composer, send


def send_request():
    return {'action': 'send', 'deviceId': DEVICE, 'conversationExternalId': 'c1',
            'peerUsername': 'peeruser', 'peerDisplayName': 'Peer User', 'body': 'hello',
            'actionId': ACTION, 'expectedSelfExternalId': SELF}


def handle(data):
    handler = tt.Handler.__new__(tt.Handler)
    handler.rfile = io.BytesIO((json.dumps(data) + '\n').encode())
    handler.wfile = io.BytesIO()
    handler.handle()
    return json.loads(handler.wfile.getvalue())


class SendIdentityTests(unittest.TestCase):
    def test_invalid_or_missing_approved_sender_rejected_before_navigation(self):
        for value in (None, '', 123, True, '0', '../123', '１２３', '123x'):
            with self.subTest(value=value), device(), send_ui() as (navigate, tap, _, _):
                request = send_request()
                request['expectedSelfExternalId'] = value
                self.assertFalse(handle(request)['ok'])
                navigate.assert_not_called()
                tap.assert_not_called()
        with device(), send_ui() as (navigate, tap, _, _):
            request = send_request()
            del request['expectedSelfExternalId']
            self.assertFalse(handle(request)['ok'])
            navigate.assert_not_called()
            tap.assert_not_called()

    def test_wrong_or_unavailable_foreground_rejected_before_navigation(self):
        for document in (prefs(FOREIGN), '<map>', prefs(omit=('current_foreground_uid',))):
            with self.subTest(document=document), device([document]), send_ui() as (navigate, tap, _, _):
                with self.assertRaises(ValueError):
                    tt.send_message(DEVICE, 'c1', 'peeruser', 'Peer User', 'hello', ACTION, SELF)
                navigate.assert_not_called()
                tap.assert_not_called()

    def test_account_switch_after_drafting_prevents_send_tap(self):
        with device([prefs(), prefs(FOREIGN)]), send_ui() as (_, tap, composer, send):
            with self.assertRaises(ValueError):
                tt.send_message(DEVICE, 'c1', 'peeruser', 'Peer User', 'hello', ACTION, SELF)
            self.assertEqual([call.args[1] for call in tap.call_args_list], [composer])

    def test_switch_during_verification_cannot_return_success(self):
        for documents in ([prefs(), prefs(), prefs(FOREIGN)],
                          [prefs(), prefs(), prefs(), prefs(FOREIGN)]):
            with self.subTest(documents=documents), device(documents) as local, send_ui() as (_, tap, composer, send):
                make_im_databases(local.directory)
                make_im_databases(local.directory, FOREIGN, 8)
                response = handle(send_request())
                self.assertFalse(response['ok'])
                self.assertNotIn('result', response)
                self.assertEqual([call.args[1] for call in tap.call_args_list], [composer, send])

    def test_bound_send_returns_approved_identity_and_database_receipt(self):
        with device() as local, send_ui():
            make_im_databases(local.directory)
            make_im_databases(local.directory, FOREIGN, 8)
            response = handle(send_request())
        self.assertTrue(response['ok'])
        self.assertEqual(response['result']['selfExternalId'], SELF)
        self.assertEqual(response['result']['externalId'], 'm1')
        self.assertEqual(response['result']['sentTime'], NOW * 1000)
        self.assertTrue(response['result']['verified'])


def node(bounds, *, text='', desc='', rid='', clickable='false', klass='android.widget.TextView'):
    element = ET.Element('node')
    element.set('bounds', bounds)
    element.set('class', klass)
    element.set('clickable', clickable)
    if text:
        element.set('text', text)
    if desc:
        element.set('content-desc', desc)
    if rid:
        element.set('resource-id', f'com.zhiliaoapp.musically:id/{rid}')
    return element


class ConversationIdTests(unittest.TestCase):
    """The id format is load-bearing: a wrong id forks history instead of merging."""

    def test_pair_id_orders_uids_ascending(self):
        # TikTok writes 0:1:<low>:<high> regardless of who is self or peer.
        peer, me = '6761877910758654982', '7643182606037943309'
        self.assertEqual(tt.pair_conversation_id(me, peer), f'0:1:{peer}:{me}')
        self.assertEqual(tt.pair_conversation_id(peer, me), f'0:1:{peer}:{me}')

    def test_pair_id_uses_big_int_arithmetic_not_string_sort(self):
        # String comparison would order '10...' before '9...'; these are 19-digit uids.
        self.assertEqual(tt.pair_conversation_id('999', '1000'), '0:1:999:1000')
        self.assertEqual(tt.pair_conversation_id('7454145068153963563', '7230480198578553858'),
                         '0:1:7230480198578553858:7454145068153963563')

    def test_synthetic_id_is_namespaced_and_stable(self):
        first = tt.synthetic_conversation_id(SELF, 'Unknown Peer')
        self.assertTrue(first.startswith('ui:'))
        self.assertNotIn(':', first[3:])
        # Stable across polls so a row merges with itself, not duplicated each sync.
        self.assertEqual(first, tt.synthetic_conversation_id(SELF, 'unknown peer'))
        self.assertNotEqual(first, tt.synthetic_conversation_id(SELF, 'Other Peer'))
        self.assertNotEqual(first, tt.synthetic_conversation_id(FOREIGN, 'Unknown Peer'))

    def test_synthetic_id_never_collides_with_a_platform_id_shape(self):
        # Inventing a plausible 0:1: value could collide with a real conversation.
        for name in ('6761877910758654982', '0:1:1:2', ''):
            self.assertFalse(tt.synthetic_conversation_id(SELF, name).startswith('0:1:'))


class UiDirectionTests(unittest.TestCase):
    def test_outbound_only_for_tiktoks_own_outbound_markers(self):
        self.assertEqual(tt.ui_direction('Sent'), 'outbound')
        self.assertEqual(tt.ui_direction('[You] hello'), 'outbound')
        self.assertEqual(tt.ui_direction('You: hello'), 'outbound')

    def test_inbound_for_any_other_non_empty_preview(self):
        for snippet in ("Yo, how's it going man!", '🌅✨', 'New message'):
            self.assertEqual(tt.ui_direction(snippet), 'inbound', snippet)

    def test_missing_preview_is_not_asserted(self):
        for snippet in (None, '', '   '):
            self.assertIsNone(tt.ui_direction(snippet))


class UiUnreadTests(unittest.TestCase):
    def test_numeric_and_overflow_badges(self):
        self.assertEqual(tt.ui_unread('3'), 3)
        self.assertEqual(tt.ui_unread('99+'), 99)
        self.assertEqual(tt.ui_unread(None), 0)
        self.assertEqual(tt.ui_unread(''), 0)

    def test_absurd_value_is_clamped_not_trusted(self):
        self.assertEqual(tt.ui_unread('99999999'), 999)


class UiTextTests(unittest.TestCase):
    def test_bidi_marks_are_stripped_so_joins_work(self):
        # TikTok prefixes many strings with U+200E; left in, the contact join fails.
        element = node('[0,0][10,10]', text='\u200ecallmejustjosh')
        self.assertEqual(tt.ui_text(element), 'callmejustjosh')
        self.assertEqual(tt.ui_desc(node('[0,0][10,10]', desc='\u200fActivity status: off')),
                         'Activity status: off')

    def test_resource_id_is_reduced_to_its_short_name(self):
        self.assertEqual(tt.ui_resource_id(node('[0,0][10,10]', rid='u6p')), 'u6p')
        self.assertEqual(tt.ui_resource_id(node('[0,0][10,10]')), '')


class UiRowParsingTests(unittest.TestCase):
    """Row extraction against the geometry actually observed on TikTok 45.3.2."""

    def inbox_nodes(self):
        root = ET.Element('hierarchy')
        # aggregate rows share the row id and must be excluded
        for label, snippet, top in (('Message requests', 'You have 1 request', 1562),
                                    ('New followers', 'elmo999 started following you.', 995)):
            row = node(f'[0,{top}][1080,{top + 189}]', rid='u6p', clickable='true',
                       klass='android.view.ViewGroup')
            row.append(node(f'[220,{top + 43}][541,{top + 95}]', text=label, rid='user_name'))
            row.append(node(f'[220,{top + 103}][526,{top + 155}]', text=snippet, rid='lpn'))
            root.append(row)
        # real conversations
        for name, snippet, badge, top in (('callmejustjosh', 'Sent', None, 1751),
                                          ('Tyler\U0001f3a7', 'Sent', '2', 1940)):
            row = node(f'[0,{top}][1080,{top + 189}]', rid='u6p', clickable='true',
                       klass='android.view.ViewGroup')
            row.append(node(f'[220,{top + 41}][470,{top + 93}]', text=f'\u200e{name}', rid='user_name'))
            row.append(node(f'[220,{top + 101}][292,{top + 148}]', text=f'\u200e{snippet}', rid='lpn'))
            if badge:
                row.append(node(f'[981,{top + 32}][1026,{top + 77}]', desc=badge, rid='zeq',
                                klass='android.view.View'))
            root.append(row)
        # a row clipped by the list edge is not a conversation yet
        clipped = node('[0,2129][1080,2145]', rid='u6p', clickable='true')
        clipped.append(node('[220,2130][470,2144]', text='partial', rid='user_name'))
        root.append(clipped)
        return list(root.iter('node'))

    def test_only_real_conversation_rows_are_returned(self):
        rows = tt.ui_conversation_rows(self.inbox_nodes())
        self.assertEqual(sorted(rows), sorted([('callmejustjosh', 'Sent'), ('Tyler\U0001f3a7', 'Sent')]))

    def test_badge_and_preview_are_carried_per_row(self):
        rows = tt.ui_conversation_rows(self.inbox_nodes())
        self.assertEqual(rows[('Tyler\U0001f3a7', 'Sent')]['badge'], '2')
        self.assertIsNone(rows[('callmejustjosh', 'Sent')]['badge'])

    def test_clipped_row_is_skipped_not_read_as_empty(self):
        rows = tt.ui_conversation_rows(self.inbox_nodes())
        self.assertNotIn(('partial', ''), rows)

    def test_rows_are_keyed_so_scrolling_does_not_duplicate(self):
        first = tt.ui_conversation_rows(self.inbox_nodes())
        second = tt.ui_conversation_rows(self.inbox_nodes())
        self.assertEqual(first.keys(), second.keys())


class UiInboxBadgeTests(unittest.TestCase):
    """Badge sits ABOVE its label; the header shares the label text. Both mattered."""

    def nodes_with(self, badge_text, badge_bounds='[751,2150][829,2192]'):
        root = ET.Element('hierarchy')
        root.append(node('[446,92][554,150]', text='Inbox'))                  # screen header
        root.append(node('[648,2225][864,2259]', text='Inbox'))               # nav tab label
        if badge_text is not None:
            root.append(node(badge_bounds, text=badge_text))                  # above the label
        return list(root.iter('node'))

    def test_badge_above_the_nav_tab_is_found(self):
        self.assertEqual(tt.ui_inbox_badge(self.nodes_with('99+')), '99+')

    def test_absent_badge_returns_none(self):
        self.assertIsNone(tt.ui_inbox_badge(self.nodes_with(None)))

    def test_a_distant_number_is_not_mistaken_for_the_badge(self):
        # A follower count elsewhere on screen must not become the unread badge.
        self.assertIsNone(tt.ui_inbox_badge(self.nodes_with('170000', '[42,474][274,716]')))

    def test_no_inbox_label_yields_none(self):
        self.assertIsNone(tt.ui_inbox_badge([node('[0,0][10,10]', text='Home')]))


class ContactJoinTests(unittest.TestCase):
    # card4life38's real uid, distinct from the module-level SELF fixture, so the
    # join is asserted against production values rather than a reused constant.
    CARD4LIFE = '7643182606037943309'
    CONTACTS = [
        ('6761877910758654982', 'joshfrmclifton', 'callmejustjosh', 'avatar-a'),
        ('7264298260885373998', '.tylerwoods', 'Tyler\U0001f3a7', 'avatar-b'),
        (CARD4LIFE, 'card4life38', 'card4life', 'avatar-self'),
    ]

    def test_display_name_joins_to_a_real_uid(self):
        people, by_nick, by_unique = tt.contact_index(self.CONTACTS)
        self.assertEqual(by_nick['callmejustjosh'], '6761877910758654982')
        self.assertEqual(people['6761877910758654982']['username'], 'joshfrmclifton')
        self.assertEqual(by_unique['.tylerwoods'], '7264298260885373998')

    def test_uids_stay_strings_so_19_digit_precision_survives(self):
        people, _, _ = tt.contact_index(self.CONTACTS)
        for identity in people.values():
            self.assertIsInstance(identity['externalId'], str)
            self.assertLessEqual(len(identity['externalId']), 20)

    def test_joining_display_name_reproduces_the_stored_conversation_id(self):
        # The real regression this guards: UI-read rows must merge with db-read
        # history rather than forking into duplicates. The expected value is the
        # format actually stored for these two uids.
        people, by_nick, _ = tt.contact_index(self.CONTACTS)
        uid = by_nick['callmejustjosh']
        self.assertEqual(tt.pair_conversation_id(self.CARD4LIFE, uid),
                         '0:1:6761877910758654982:7643182606037943309')
        self.assertEqual(people[uid]['displayName'], 'callmejustjosh')
        # Same rule from the peer's perspective; ordering must not depend on it.
        self.assertEqual(tt.pair_conversation_id(uid, self.CARD4LIFE),
                         '0:1:6761877910758654982:7643182606037943309')


class EncryptedStoreRoutingTests(unittest.TestCase):
    """Only encryption may reroute; every other failure stays fail-closed."""

    def test_encrypted_store_raises_the_typed_error(self):
        with device() as local:
            Path(local.directory, f'encrypted_{SELF}_im.db').write_bytes(b'\x53\x8e\xd8\x0f not sqlite')
            Path(local.directory, f'db_im_contact-{SELF}').write_bytes(b'x')
            with self.assertRaises(tt.EncryptedImStore):
                tt.db_snapshot(DEVICE)

    def test_missing_store_still_fails_closed(self):
        with device() as local:
            Path(local.directory, f'db_im_contact-{SELF}').write_bytes(b'x')
            with self.assertRaises(Exception) as caught:
                tt.db_snapshot(DEVICE)
            self.assertNotIsInstance(caught.exception, tt.EncryptedImStore)
            self.assertIn('never materialized', str(caught.exception))

    def test_snapshot_reroutes_encryption_to_the_ui_reader(self):
        with patch.object(tt, 'db_snapshot', side_effect=tt.EncryptedImStore('encrypted')), \
             patch.object(tt, 'ui_snapshot', return_value={'readTransport': 'ui-accessibility'}) as ui:
            self.assertEqual(tt.snapshot(DEVICE)['readTransport'], 'ui-accessibility')
            ui.assert_called_once_with(DEVICE)

    def test_snapshot_does_not_swallow_other_errors(self):
        with patch.object(tt, 'db_snapshot', side_effect=RuntimeError('device offline')), \
             patch.object(tt, 'ui_snapshot') as ui:
            with self.assertRaises(RuntimeError):
                tt.snapshot(DEVICE)
            ui.assert_not_called()


class UiSnapshotGuardTests(unittest.TestCase):
    """Opening a thread flips read state, which is OPERATOR_INTENT, not a sync."""

    def test_a_falling_unread_count_rejects_the_read(self):
        for before, after in (('99+', '97+'), ('3', '2'), ('12', '0')):
            with self.subTest(before=before, after=after):
                self.assertFalse(tt.ui_read_is_side_effect_free(before, after))

    def test_stable_or_rising_unread_is_accepted(self):
        for before, after in (('99+', '99+'), ('3', '4'), ('0', '2')):
            with self.subTest(before=before, after=after):
                self.assertTrue(tt.ui_read_is_side_effect_free(before, after))

    def test_an_absent_badge_is_not_treated_as_a_side_effect(self):
        # A pass where the badge was never rendered cannot be compared.
        self.assertTrue(tt.ui_read_is_side_effect_free(None, '2'))
        self.assertTrue(tt.ui_read_is_side_effect_free('99+', None))
        self.assertTrue(tt.ui_read_is_side_effect_free(None, None))

    def test_badge_read_from_the_real_45_3_2_geometry_is_comparable(self):
        nodes = [node('[446,92][554,150]', text='Inbox'),
                 node('[648,2225][864,2259]', text='Inbox'),
                 node('[751,2150][829,2192]', text='99+')]
        self.assertEqual(tt.ui_inbox_badge(nodes), '99+')
        self.assertFalse(tt.ui_read_is_side_effect_free(tt.ui_inbox_badge(nodes), '5'))


class UiDirectionMarkerTests(unittest.TestCase):
    """'Sent' is a direction signal, never message content."""

    def test_outbound_marker_is_not_stored_as_a_body(self):
        for snippet in ('Sent', 'sent', '[You]', 'You:', 'You: hello there'):
            self.assertTrue(tt.ui_is_direction_marker(snippet), snippet)

    def test_a_real_preview_is_kept(self):
        for snippet in ("Yo, how's it going man!", 'Hey man', '🌅✨', 'Sent you a video'):
            self.assertFalse(tt.ui_is_direction_marker(snippet), snippet)

    def test_marker_still_yields_direction(self):
        self.assertEqual(tt.ui_direction('Sent'), 'outbound')
        self.assertTrue(tt.ui_is_direction_marker('Sent'))


class UiScrollResetTests(unittest.TestCase):
    """Coverage must not depend on where the previous read left the list."""

    def test_signature_is_order_independent(self):
        self.assertEqual(tt.ui_list_signature([]), ())
        # Same visible rows in either document order produce the same signature,
        # so a re-render cannot look like the list moved.
        rows = {('peer', 'snippet'): {'name': 'peer', 'snippet': 'snippet', 'badge': None, 'top': 1}}
        with patch.object(tt, 'ui_conversation_rows', return_value=rows):
            first = tt.ui_list_signature([object()])
            second = tt.ui_list_signature([object(), object()])
        self.assertEqual(first, (('peer', 'snippet'),))
        self.assertEqual(first, second)

    def test_reset_stops_when_the_list_stops_changing(self):
        calls = {'swipes': 0, 'dumps': 0}
        stable = [('peer', 'snippet')]

        def fake_dump(device_id):
            calls['dumps'] += 1
            return []

        def fake_rows(nodes):
            return {tuple(stable[0]): {'name': stable[0][0], 'snippet': stable[0][1],
                                       'badge': None, 'top': 1}}

        def fake_adb(device_id, *args, **kwargs):
            if 'swipe' in args:
                calls['swipes'] += 1
            return ''

        with patch.object(tt, 'dump_nodes', side_effect=fake_dump), \
             patch.object(tt, 'ui_conversation_rows', side_effect=fake_rows), \
             patch.object(tt, 'adb', side_effect=fake_adb), \
             patch.object(tt.time, 'sleep'):
            self.assertTrue(tt.ui_scroll_to_top(DEVICE, max_swipes=6))
        # One confirming swipe after the list stops changing, then it returns.
        self.assertLessEqual(calls['swipes'], 2)

    def test_reset_gives_up_bounded_rather_than_scrolling_forever(self):
        calls = {'swipes': 0}
        changing = {'n': 0}

        def fake_rows(nodes):
            changing['n'] += 1
            return {(f'peer{changing["n"]}', 'x'): {'name': f'peer{changing["n"]}', 'snippet': 'x',
                                                    'badge': None, 'top': 1}}

        def fake_adb(device_id, *args, **kwargs):
            if 'swipe' in args:
                calls['swipes'] += 1
            return ''

        with patch.object(tt, 'dump_nodes', return_value=[]), \
             patch.object(tt, 'ui_conversation_rows', side_effect=fake_rows), \
             patch.object(tt, 'adb', side_effect=fake_adb), \
             patch.object(tt.time, 'sleep'):
            self.assertFalse(tt.ui_scroll_to_top(DEVICE, max_swipes=5))
        self.assertEqual(calls['swipes'], 5)


if __name__ == '__main__':
    unittest.main()
