"""TikTok native worker fail-closed and ADB-pull regression tests.

Regression guard for a real production false-positive: the worker used to read
TikTok's IM databases from ROOTS, bind-mounted data directories on the worker
host. Those files survive a stopped container, so snapshot() once reported a
healthy 224-conversation sync from five-day-old files belonging to an exited
vessel (device 25) - and remote ARM phones reached over SSH tunnels have no
bind-mount at all, making live ARM TikTok DMs impossible. The worker now pulls
the databases off the device over ADB (fetch_im_databases, mirroring the
Instagram worker's fetch_direct_db) and gates every read on `adb get-state`.

No device, Docker, network, or root access is used; adb/run are mocked and the
parser runs against synthetic SQLite files.
"""
import importlib.util
import os
import sqlite3
import sys
import tempfile
from pathlib import Path
import unittest
from unittest.mock import patch

# The worker imports grp at module top for its socket directory ownership, but
# only uses it inside main(), which tests never run. grp is Unix-only, so stub
# it to keep the suite runnable on the Windows operator PC too.
sys.modules.setdefault('grp', type(sys)('grp'))

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]


def load(name, relative):
    spec = importlib.util.spec_from_file_location(name, REPO / relative)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


tt = load('omni_tiktok_native', 'scripts/worker/omni-tiktok-native.py')

DEVICE = 25  # an approved execution slot present in SERIALS


class RequireDeviceOnlineTests(unittest.TestCase):
    def test_passes_when_adb_reports_device(self):
        with patch.object(tt, 'run', return_value='device\n'):
            tt.require_device_online(DEVICE)  # must not raise

    def test_fails_closed_when_adb_reports_offline(self):
        with patch.object(tt, 'run', return_value='offline\n'):
            with self.assertRaises(ValueError) as ctx:
                tt.require_device_online(DEVICE)
        self.assertIn('not online', str(ctx.exception))

    def test_fails_closed_when_device_is_unreachable(self):
        # `adb get-state` on a dead serial exits non-zero, which run() turns
        # into a RuntimeError; blank stdout is the in-band unreachable case.
        with patch.object(tt, 'run', return_value='\n'):
            with self.assertRaises(ValueError):
                tt.require_device_online(DEVICE)
        with patch.object(tt, 'run', side_effect=RuntimeError('device offline')):
            with self.assertRaises(RuntimeError):
                tt.require_device_online(DEVICE)


def make_im_databases(dest_dir, self_id=7454145068153963563, conversations=2):
    """Write a synthetic <self_id>_im.db + matching db_im_contact file."""
    im = sqlite3.connect(os.path.join(dest_dir, f'{self_id}_im.db'))
    im.executescript("""
      create table conversation_list (conversation_id text, unread_count int,
        updated_time int, last_msg_uuid text);
      create table participant (conversation_id text, user_id int);
      create table msg (msg_uuid text, conversation_id text, type int, sender int,
        created_time int, content text, status int, read_status int, deleted int);
      insert into conversation_list values ('c1', 1, 1726574500000, 'm1');
      insert into conversation_list values ('c2', 0, 1726574400000, 'm2');
      insert into participant values ('c1', ?); insert into participant values ('c1', 999);
      insert into participant values ('c2', ?); insert into participant values ('c2', 888);
      insert into msg values ('m1','c1',7,?,1726574500000,'{"text":"hello"}',2,0,0);
      insert into msg values ('m2','c2',7,999,1726574400000,'{"text":"hi back"}',2,1,0);
    """.replace('?', str(self_id)))
    im.commit(); im.close()
    contact = sqlite3.connect(os.path.join(dest_dir, f'db_im_contact-{self_id}'))
    contact.execute("""create table IM_USER_BASE_INFO
      (UID int, UNIQUE_ID text, NICK_NAME text, AVATAR_THUMB text)""")
    contact.execute("insert into IM_USER_BASE_INFO values (999,'peeruser','Peer User','u')")
    contact.execute("insert into IM_USER_BASE_INFO values (888,'other','Other','u2')")
    contact.commit(); contact.close()
    return self_id


class FetchImDatabasesTests(unittest.TestCase):
    def test_offline_device_raises_before_any_pull(self):
        with patch.object(tt, 'run', return_value='offline\n'):
            with tempfile.TemporaryDirectory() as d:
                with self.assertRaises(ValueError):
                    tt.fetch_im_databases(DEVICE, d)
                self.assertEqual(os.listdir(d), [])

    def test_no_im_database_on_device_raises(self):
        # ls output has only pre-login placeholder dbs, no <digits>_im.db.
        def fake_run(args, **kwargs):
            if args[3:5] == ['get-state']:
                return 'device\n'
            if 'ls' in args:
                return '1233@bd_tea_agent.db\n1233_feature_engineering.db\n'
            if 'id -u' in ' '.join(map(str, args)):
                return '0\n'
            return ''
        with patch.object(tt, 'run', side_effect=fake_run):
            with tempfile.TemporaryDirectory() as d:
                with self.assertRaises(ValueError) as ctx:
                    tt.fetch_im_databases(DEVICE, d)
        self.assertIn('never materialized', str(ctx.exception))

    def test_pulls_im_and_contact_databases(self):
        # Simulate the device shell ls, the cp-to-staging, and adb pull writing
        # the file locally (a real pull writes to the destination path).
        listing = '999_im.db\n999_im.db-wal\ndb_im_contact-999\njunk.db\n'

        def fake_run(args, **kwargs):
            joined = ' '.join(str(a) for a in args)
            if 'get-state' in joined:
                return 'device\n'
            if ' id -u' in joined:
                return '0\n'
            if f'ls {tt.REMOTE_DBS}' in joined:
                return listing
            if 'pull' in args:
                remote, local = args[-2], args[-1]
                name = os.path.basename(remote)
                if name.endswith('-wal'):
                    raise RuntimeError('source not found')  # sidecars best-effort
                with open(local, 'wb') as fh:
                    fh.write(b'x')
                return f'1 file pulled. {remote} -> {local}'
            return ''

        with patch.object(tt, 'run', side_effect=fake_run):
            with tempfile.TemporaryDirectory() as d:
                tt.fetch_im_databases(DEVICE, d)
                names = set(os.listdir(d))
        self.assertIn('999_im.db', names)
        self.assertIn('db_im_contact-999', names)
        self.assertNotIn('junk.db', names)  # only IM/contact files are pulled


class LocateImDatabaseTests(unittest.TestCase):
    def test_selects_database_with_most_conversations(self):
        with tempfile.TemporaryDirectory() as d:
            make_im_databases(d, self_id=111, conversations=2)
            second = sqlite3.connect(os.path.join(d, '222_im.db'))
            second.execute('create table conversation_list (x int)')
            second.execute('insert into conversation_list values (1)')
            second.commit(); second.close()
            self_id, path = tt.locate_im_database(d)
            self.assertEqual(self_id, 111)
            self.assertTrue(path.endswith('111_im.db'))

    def test_empty_directory_fails_closed(self):
        with tempfile.TemporaryDirectory() as d:
            with self.assertRaises(ValueError):
                tt.locate_im_database(d)


class SnapshotTests(unittest.TestCase):
    def test_snapshot_propagates_liveness_failure_without_parsing(self):
        # fetch_im_databases gates on require_device_online (covered above);
        # snapshot must surface that failure and never return data.
        boom = ValueError('Device 25 is not online over ADB')
        with patch.object(tt, 'fetch_im_databases', side_effect=boom):
            with self.assertRaises(ValueError):
                tt.snapshot(DEVICE)

    def test_snapshot_parses_pulled_databases(self):
        self_id = 7454145068153963563
        def fake_fetch(device_id, dest_dir):
            make_im_databases(dest_dir, self_id=self_id)
        with patch.object(tt, 'fetch_im_databases', side_effect=fake_fetch):
            result = tt.snapshot(DEVICE)
        self.assertEqual(result['deviceId'], DEVICE)
        self.assertEqual(result['selfExternalId'], str(self_id))
        self.assertEqual(len(result['conversations']), 2)
        c1 = next(c for c in result['conversations'] if c['externalId'] == 'c1')
        self.assertEqual(c1['peer']['username'], 'peeruser')
        self.assertEqual(c1['unreadCount'], 1)
        self.assertEqual(c1['lastMessageBody'], 'hello')
        self.assertEqual(c1['lastMessageDirection'], 'outbound')
        self.assertEqual(len(result['messages']), 2)


if __name__ == '__main__':
    unittest.main()
