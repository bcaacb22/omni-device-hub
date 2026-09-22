"""Instagram direct.db parser regression tests.

These exercise the production parser in scripts/worker/omni-instagram-native.py
against a scrubbed synthetic capture (fixtures/instagram-direct-sample.db).
No device, Docker, network, or root access is used. The real capture pulled from
a live phone (NewOmni/.tmp/direct.db) is never committed - it holds live user data.
"""
import importlib.util
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
FIXTURE = HERE / 'fixtures' / 'instagram-direct-sample.db'


def load(name, relative):
    spec = importlib.util.spec_from_file_location(name, REPO / relative)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


ig = load('omni_instagram_native', 'scripts/worker/omni-instagram-native.py')

SELF = '11111111111'
PEER = '22222222222'
PEER2 = '33333333333'


class ParseDirectDbTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.snapshot = ig.parse_direct_db(str(FIXTURE))

    def test_self_id_comes_from_session_table(self):
        self.assertEqual(self.snapshot['selfExternalId'], SELF)

    def test_thread_peer_resolved_from_thread_info_users(self):
        t1 = next(c for c in self.snapshot['conversations'] if c['externalId'] == 'T1')
        self.assertEqual(t1['peer']['externalId'], PEER)
        self.assertEqual(t1['peer']['username'], 'peeruser')
        self.assertEqual(t1['peer']['displayName'], 'Peer User')
        self.assertEqual(t1['peer']['avatarUrl'], 'https://example.invalid/p.jpg')

    def test_peer_without_thread_info_falls_back_to_recipient_ids(self):
        t2 = next(c for c in self.snapshot['conversations'] if c['externalId'] == 'T2')
        # recipient_ids holds self,peer; the self id must be excluded.
        self.assertEqual(t2['peer']['externalId'], PEER2)

    def test_unread_badge_maps_to_unread_count(self):
        t1 = next(c for c in self.snapshot['conversations'] if c['externalId'] == 'T1')
        t2 = next(c for c in self.snapshot['conversations'] if c['externalId'] == 'T2')
        self.assertEqual(t1['unreadCount'], 1)
        self.assertEqual(t2['unreadCount'], 0)

    def test_last_message_is_newest_by_timestamp(self):
        t1 = next(c for c in self.snapshot['conversations'] if c['externalId'] == 'T1')
        self.assertEqual(t1['lastMessageExternalId'], 'S3')
        self.assertEqual(t1['lastMessageBody'], 'newest inbound')
        self.assertEqual(t1['lastMessageDirection'], 'inbound')
        self.assertEqual(t1['lastMessageTime'], 1726574500000)

    def test_direction_inferred_from_message_sender_vs_self(self):
        by_id = {m['externalId']: m for m in self.snapshot['messages']}
        self.assertEqual(by_id['S2']['direction'], 'outbound')  # sender == self
        self.assertEqual(by_id['c1']['direction'], 'inbound')   # sender == peer
        self.assertEqual(by_id['S3']['direction'], 'inbound')

    def test_body_read_from_message_json_when_text_column_null(self):
        by_id = {m['externalId']: m for m in self.snapshot['messages']}
        self.assertEqual(by_id['S3']['body'], 'newest inbound')

    def test_non_text_message_is_flagged_as_media(self):
        by_id = {m['externalId']: m for m in self.snapshot['messages']}
        self.assertTrue(by_id['S4']['media'])   # 'like' with no body
        self.assertFalse(by_id['c1']['media'])  # plain text

    def test_message_without_server_or_client_id_is_dropped(self):
        ids = {m['externalId'] for m in self.snapshot['messages']}
        self.assertNotIn('', ids)
        bodies = {m['body'] for m in self.snapshot['messages']}
        self.assertNotIn('orphan', bodies)

    def test_client_item_id_used_until_server_id_syncs(self):
        by_id = {m['externalId']: m for m in self.snapshot['messages']}
        self.assertIn('c1', by_id)  # server_item_id was NULL


class FindSentMessageTests(unittest.TestCase):
    def find(self, body, earliest_ms=0, self_id=SELF):
        return ig.find_sent_message(str(FIXTURE), 'T1', body, earliest_ms, self_id)

    def test_locates_outbound_by_server_item_id(self):
        found = self.find('reply from self')
        self.assertIsNotNone(found)
        self.assertEqual(found['externalId'], 'S2')
        self.assertEqual(found['sentTime'], 1726574450000)

    def test_unknown_body_is_not_verified(self):
        self.assertIsNone(self.find('never sent this'))

    def test_inbound_message_cannot_verify_as_sent(self):
        # 'hello from peer' was sent by the peer; it must not pass as our reply.
        self.assertIsNone(self.find('hello from peer'))

    def test_timestamp_floor_excludes_older_messages(self):
        self.assertIsNone(self.find('reply from self', earliest_ms=1726574460000))

    def test_verification_sentinel_value(self):
        self.assertEqual(ig.VERIFICATION, 'native-instagram-direct-db')


class SnapshotFailureTests(unittest.TestCase):
    """An outage must never look like an empty inbox.

    A terminated worker VM once produced a 'successful' sync reporting 0
    conversations because the ADB failure was swallowed. These lock that out.
    """

    def test_unreachable_device_raises_instead_of_reporting_zero(self):
        # ensure_adb_root has its own tests; stubbed so this one fails fast
        # instead of burning the root-establishment deadline.
        with patch.object(ig, 'ensure_adb_root'), \
             patch.object(ig, 'adb', side_effect=RuntimeError('device offline')):
            with self.assertRaises(RuntimeError):
                ig.snapshot_db(28)

    def test_missing_direct_db_on_device_raises(self):
        with patch.object(ig, 'ensure_adb_root'), \
             patch.object(ig, 'adb', return_value=''), \
             patch.object(ig, 'run', side_effect=RuntimeError('adb pull failed')):
            with self.assertRaises(RuntimeError):
                ig.snapshot_db(28)

    def test_schema_drift_raises_instead_of_reporting_zero(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / 'drift.db'
            db = sqlite3.connect(str(path))
            db.execute('CREATE TABLE session (user_id TEXT, value TEXT)')
            db.execute('INSERT INTO session VALUES (?, ?)', (SELF, '{}'))
            db.execute('CREATE TABLE threads (thread_id TEXT, recipient_ids TEXT,'
                       ' last_activity_time INTEGER, is_unread_badging INTEGER, thread_info TEXT)')
            db.commit(); db.close()
            # `messages` is absent - an Instagram schema change, not an empty inbox.
            with self.assertRaises(sqlite3.OperationalError):
                ig.parse_direct_db(str(path))

    def test_genuinely_empty_inbox_still_reports_zero(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / 'empty.db'
            db = sqlite3.connect(str(path))
            db.execute('CREATE TABLE session (user_id TEXT, value TEXT)')
            db.execute('INSERT INTO session VALUES (?, ?)', (SELF, '{}'))
            db.execute('CREATE TABLE threads (thread_id TEXT, recipient_ids TEXT,'
                       ' last_activity_time INTEGER, is_unread_badging INTEGER, thread_info TEXT)')
            db.execute('CREATE TABLE messages (thread_id TEXT, server_item_id TEXT,'
                       ' client_item_id TEXT, timestamp INTEGER, message_type TEXT,'
                       ' text TEXT, message TEXT)')
            db.commit(); db.close()
            snap = ig.parse_direct_db(str(path))
            self.assertEqual(snap['selfExternalId'], SELF)
            self.assertEqual(snap['conversations'], [])
            self.assertEqual(snap['messages'], [])

    def test_malformed_row_does_not_void_the_snapshot(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / 'partial.db'
            db = sqlite3.connect(str(path))
            db.execute('CREATE TABLE session (user_id TEXT, value TEXT)')
            db.execute('INSERT INTO session VALUES (?, ?)', (SELF, '{}'))
            db.execute('CREATE TABLE threads (thread_id TEXT, recipient_ids TEXT,'
                       ' last_activity_time INTEGER, is_unread_badging INTEGER, thread_info TEXT)')
            db.execute('CREATE TABLE messages (thread_id TEXT, server_item_id TEXT,'
                       ' client_item_id TEXT, timestamp INTEGER, message_type TEXT,'
                       ' text TEXT, message TEXT)')
            db.execute('INSERT INTO messages VALUES (?,?,?,?,?,?,?)',
                       ('T1', 'S1', None, 1, 'text', 'good', 'not json at all'))
            db.commit(); db.close()
            snap = ig.parse_direct_db(str(path))
            self.assertEqual(len(snap['messages']), 1)
            self.assertEqual(snap['messages'][0]['body'], 'good')
            self.assertIsNone(snap['messages'][0]['direction'])


class EnsureAdbRootTests(unittest.TestCase):
    """direct.db lives in another app's private dir, so adbd must be root.

    Root does not survive a phone container or VM restart; without this the
    snapshot silently returns nothing and the gate looks healthy while unreadable.
    """

    def test_no_root_call_when_already_root(self):
        calls = []
        with patch.object(ig, 'adb', return_value='0'), \
             patch.object(ig, 'run', side_effect=lambda *a, **k: calls.append(a)):
            ig.ensure_adb_root(28)
        self.assertEqual(calls, [], 'a rooted adbd must not be restarted')

    def test_requests_root_when_adbd_is_shell_uid(self):
        uids = iter(['2000', '2000', '0'])
        clock = iter([0, 1, 2, 3, 4])
        with patch.object(ig, 'adb', side_effect=lambda *a, **k: next(uids)), \
             patch.object(ig, 'run', return_value='') as mock_run, \
             patch.object(ig.time, 'sleep'), \
             patch.object(ig.time, 'monotonic', side_effect=lambda: next(clock, 4)):
            ig.ensure_adb_root(28)
        argv = [call.args[0] for call in mock_run.call_args_list]
        self.assertTrue(any('root' in command for command in argv),
                        'adbd at uid 2000 must be asked to become root')

    def test_raises_when_image_refuses_root(self):
        # `adb root` exits 0 even where it is refused, so the uid must be re-read.
        clock = iter([0, 1, 2, 100])
        with patch.object(ig, 'adb', return_value='2000'), \
             patch.object(ig, 'run', return_value=''), \
             patch.object(ig.time, 'sleep'), \
             patch.object(ig.time, 'monotonic', side_effect=lambda: next(clock, 100)):
            with self.assertRaises(RuntimeError) as ctx:
                ig.ensure_adb_root(28)
        self.assertIn('not running as root', str(ctx.exception))

    def test_fetch_direct_db_ensures_root_before_copying(self):
        with tempfile.TemporaryDirectory() as d:
            with patch.object(ig, 'ensure_adb_root') as ensure, \
                 patch.object(ig, 'adb', return_value=''), \
                 patch.object(ig, 'run', side_effect=RuntimeError('pull failed')):
                with self.assertRaises(RuntimeError):
                    ig.fetch_direct_db(28, d)
            ensure.assert_called_once_with(28)


if __name__ == '__main__':
    unittest.main()
