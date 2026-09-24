"""Exercise the checkpoint/clear boundary with fake Docker and ADB, without root."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import unittest


REPO = Path(__file__).resolve().parents[3]
PACKAGES = ('com.zhiliaoapp.musically', 'com.instagram.android')
CLEAR_BOUNDARY = 89

# Docker resolves /data inside a private fixture. Real tar/gzip perform archive
# creation and validation; only Android commands and privileged install are fake.
FAKE_COMMAND = r'''#!/usr/bin/env python3
import json
import os
from pathlib import Path
import subprocess
import sys

name = Path(sys.argv[0]).name
args = sys.argv[1:]
root = Path(os.environ['FIXTURE'])
mode = os.environ['FAILURE_MODE']

def event(value):
    with (root / 'events').open('a') as out:
        out.write(json.dumps(value) + '\n')

def run(tool, argv, **kwargs):
    return subprocess.run([os.environ['REAL_' + tool.upper()], *argv], **kwargs)

if name == 'sudo':
    assert args[:4] == ['install', '-d', '-m', '0700'], args
    for path in args[-2:]:
        directory = Path(path)
        assert directory.is_relative_to(root), path
        directory.mkdir(parents=True, mode=0o700, exist_ok=True)
    sys.exit(0)
if name == 'adb':
    if args[-1] == 'get-state':
        print('device')
    else:
        assert args[2:5] == ['shell', 'dumpsys', 'package'], args
        print('versionCode=123')
    sys.exit(0)
if name in ('gzip', 'tar'):
    if name == 'gzip' and not args:
        result = run('gzip', [], input=sys.stdin.buffer.read(), capture_output=True)
        data = result.stdout
        if mode == 'corrupt-gzip':
            data = data[:-6]
        sys.stdout.buffer.write(data)
        sys.exit(42 if mode == 'gzip-failure' else result.returncode)
    result = run(name, args)
    sys.exit(42 if name == 'tar' and mode == 'listing-failure' else result.returncode)
assert name == 'docker', name
if args[0] == 'inspect':
    print('running')
    sys.exit(0)
assert args[:2] == ['exec', 'checkpoint-test'], args
args = args[2:]
if args[0] == 'settings':
    print('1')
elif args[:2] == ['am', 'force-stop']:
    event(['stop', args[2]])
    if mode == 'stop-failure' and args[2] == 'com.instagram.android':
        sys.exit(42)
elif args[0] == 'test':
    assert args[2].startswith('/data/'), args
    path = root / 'data' / args[2][len('/data/'):]
    ok = {'-d': path.is_dir, '-e': path.exists, '-L': path.is_symlink}[args[1]]()
    sys.exit(0 if ok else 1)
elif args == ['sync']:
    pass
elif args[0] == 'tar':
    assert args[1:5] == ['-C', '/data', '-cf', '-'], args
    checkpoints = list((root / 'checkpoints').glob('*.tar.gz'))
    event(['capture', [p.stat().st_mode & 0o777 for p in checkpoints]])
    members = args[5:]
    if mode == 'incomplete':
        members = [p for p in members if p != 'user/0/com.instagram.android']
    if mode == 'empty':
        members = ['-T', '/dev/null']
    result = run('tar', ['-C', str(root / 'data'), '-cf', '-', *members])
    sys.exit(42 if mode == 'capture-failure' else result.returncode)
elif args[:2] == ['pm', 'clear']:
    event(['clear', args[2]])
    # Stop at the destructive boundary; restore/version behavior is not changed.
    sys.exit(89)
else:
    raise AssertionError(args)
'''


@unittest.skipIf(os.name == 'nt', 'requires Linux bash/tar/gzip; no Docker or root required')
class ProfileCheckpointTests(unittest.TestCase):
    def exercise(self, failure='none'):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        commands = root / 'bin'
        commands.mkdir()
        for command in ('docker', 'adb', 'sudo', 'gzip', 'tar'):
            executable = commands / command
            executable.write_text(FAKE_COMMAND)
            executable.chmod(0o755)
        credentials = root / 'credential-data'
        credentials.mkdir()
        (root / 'data/user').mkdir(parents=True)
        (root / 'data/user/0').symlink_to(credentials, target_is_directory=True)
        (root / 'host/user').mkdir(parents=True)
        # A host-visible absolute Android link must not be used for checkpointing.
        (root / 'host/user/0').symlink_to('/nonexistent-android-data/user', target_is_directory=True)
        for package in PACKAGES:
            app = credentials / package
            app.mkdir()
            if not (failure == 'empty-app' and package == PACKAGES[1]):
                (app / 'databases').mkdir()
                (app / 'databases/session.db').write_bytes(('session:' + package).encode())
            for prefix in ('user_de/0', 'misc/profiles/cur/0'):
                path = root / 'data' / prefix / package
                path.mkdir(parents=True)
                (path / 'state').write_bytes(b'auxiliary state')
        if failure == 'missing-app':
            shutil.rmtree(credentials / PACKAGES[1])
        if failure == 'symlink-app':
            app = credentials / PACKAGES[1]
            app.rename(root / 'linked-app')
            app.symlink_to(root / 'linked-app', target_is_directory=True)
        profile = root / 'profile'
        profile.mkdir()
        archive = profile / 'app-profiles.tar.gz'
        with tarfile.open(archive, 'w:gz'):
            pass
        digest = hashlib.sha256(archive.read_bytes()).hexdigest()
        (profile / 'SHA256SUMS').write_text(digest + '  app-profiles.tar.gz\n')
        for package in PACKAGES:
            (profile / ('package-' + package + '.txt')).write_text('versionCode=123\n')
        # Sandbox the two fixed output roots without modifying checkpoint logic.
        loader = root / 'loader.sh'
        source = (REPO / 'scripts/worker/load-duoplus-profile-canary.sh').read_text()
        source = source.replace('/srv/redroid/account-profiles/runtime', str(root / 'runtime'))
        source = source.replace('/srv/redroid/account-profiles/checkpoints', str(root / 'checkpoints'))
        loader.write_text(source)
        env = {**os.environ, 'PATH': str(commands) + os.pathsep + os.environ['PATH'],
               'FIXTURE': str(root), 'FAILURE_MODE': failure,
               'REAL_TAR': shutil.which('tar'), 'REAL_GZIP': shutil.which('gzip'),
               'OMNI_CONTAINER': 'checkpoint-test', 'OMNI_ADB_SERIAL': 'fake-device',
               'OMNI_DATA_DIR': str(root / 'host'), 'DUO_EXTRACT_DIR': str(profile),
               'OMNI_PROFILE_NAME': 'test', 'OMNI_PROFILE_PACKAGES': ','.join(PACKAGES)}
        result = subprocess.run(['bash', str(loader)], env=env, capture_output=True, text=True)
        events = [json.loads(line) for line in (root / 'events').read_text().splitlines()]
        return root, result, events

    def test_complete_private_checkpoint_precedes_first_clear(self):
        root, result, events = self.exercise()
        self.assertEqual(result.returncode, CLEAR_BOUNDARY, result.stdout + result.stderr)
        self.assertEqual(events, [['stop', p] for p in PACKAGES] +
                         [['capture', [0o600]], ['clear', PACKAGES[0]]])
        checkpoint, = (root / 'checkpoints').glob('*.tar.gz')
        self.assertEqual(checkpoint.stat().st_mode & 0o777, 0o600)
        checksum = Path(str(checkpoint) + '.sha256')
        self.assertEqual(checksum.stat().st_mode & 0o777, 0o600)
        self.assertEqual(checksum.read_text().split()[0], hashlib.sha256(checkpoint.read_bytes()).hexdigest())
        with tarfile.open(checkpoint, 'r:gz') as backup:
            for package in PACKAGES:
                self.assertTrue(backup.getmember('user/0/' + package).isdir())
                self.assertEqual(backup.extractfile('user/0/' + package + '/databases/session.db').read(),
                                 ('session:' + package).encode())
                for prefix in ('user_de/0', 'misc/profiles/cur/0'):
                    self.assertEqual(backup.extractfile(prefix + '/' + package + '/state').read(),
                                     b'auxiliary state')

    def test_failures_never_clear_either_selected_package(self):
        for failure in ('stop-failure', 'missing-app', 'symlink-app', 'empty-app',
                        'capture-failure', 'gzip-failure', 'corrupt-gzip',
                        'listing-failure', 'incomplete', 'empty'):
            with self.subTest(failure=failure):
                root, result, events = self.exercise(failure)
                self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertNotEqual(result.returncode, CLEAR_BOUNDARY, result.stdout + result.stderr)
                self.assertFalse(any(event[0] == 'clear' for event in events), events)
                self.assertFalse(list((root / 'checkpoints').glob('*.sha256')))


if __name__ == '__main__':
    unittest.main()
