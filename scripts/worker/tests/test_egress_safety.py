"""Failure-path regression tests. No Docker/network/root access is used."""
import copy
import importlib.util
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

REPO = Path(__file__).resolve().parents[3]


def load(name, relative):
    spec = importlib.util.spec_from_file_location(name, REPO / relative)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


ready = load('ready', 'scripts/worker/omni-readiness.py')
policy = load('policy', 'redroid/enforcer/policy.py')
guard = load('guard', 'scripts/worker/omni-host-guard.py')
PHONE = 'omni-phone-test'
IP = '82.23.103.150'


def container(id, pid, network):
    return {'Id': id, 'State': {'Running': True, 'Paused': False, 'Pid': pid,
                              'StartedAt': 'first'}, 'RestartCount': 0,
            'HostConfig': {'RestartPolicy': {'Name': 'no'}, 'NetworkMode': network},
            'NetworkSettings': {'Networks': {PHONE: {}}}}


class ReadinessTests(unittest.TestCase):
    def setUp(self):
        self.phone = container('phone-id', 10, PHONE)
        self.enforcer = container('enforcer-id', 20, 'container:phone-id')

    def test_namespace_mismatch_is_no_go(self):
        with patch.object(ready.os, 'readlink', side_effect=['net:[1]', 'net:[2]']):
            with self.assertRaises(ValueError):
                ready.validate_attachment(self.phone, self.enforcer, PHONE)

    def test_same_namespace_but_wrong_container_is_no_go(self):
        self.enforcer['HostConfig']['NetworkMode'] = 'container:old-phone'
        with self.assertRaises(ValueError):
            ready.validate_attachment(self.phone, self.enforcer, PHONE)

    def test_additional_network_is_no_go(self):
        self.phone['NetworkSettings']['Networks']['bridge'] = {}
        with self.assertRaises(ValueError):
            ready.validate_attachment(self.phone, self.enforcer, PHONE)

    def test_independent_restart_is_no_go(self):
        self.phone['HostConfig']['RestartPolicy']['Name'] = 'unless-stopped'
        with self.assertRaises(ValueError):
            ready.validate_attachment(self.phone, self.enforcer, PHONE)

    def fake_run(self, *args, **kwargs):
        if 'getprop' in args:
            return {'sys.boot_completed': '1', 'ro.product.model': 'Pixel 6',
                    'ro.hardware': 'oriole', 'ro.build.tags': 'release-keys',
                    'ro.serialno': 'serial123'}[args[-1]]
        if '-c' in args:
            return 'HTTP/1.0 200 OK\n\n' + IP
        return ''

    def exercise(self, run=None, inspections=None):
        with patch.object(ready, 'run', side_effect=run or self.fake_run), \
             patch.object(ready, 'inspect', side_effect=inspections or
                          [self.phone, self.enforcer, self.phone, self.enforcer]), \
             patch.object(ready.os, 'readlink', return_value='net:[1]'), \
             patch.object(ready.time, 'sleep'):
            ready.gate(PHONE, 'serial123', IP, '1080')

    def test_all_verified_conditions_pass(self):
        self.exercise()

    def test_failed_policy_tool_cannot_pass(self):
        def fail(*args, **kwargs):
            if '/usr/local/bin/policy.py' in args:
                raise subprocess.CalledProcessError(1, 'policy')
            return self.fake_run(*args, **kwargs)
        with self.assertRaises(subprocess.CalledProcessError):
            self.exercise(run=fail)

    def test_failed_network_probe_cannot_pass(self):
        def fail(*args, **kwargs):
            if '-c' in args:
                raise subprocess.TimeoutExpired('probe', 25)
            return self.fake_run(*args, **kwargs)
        with self.assertRaises(ValueError):
            self.exercise(run=fail)

    def test_restart_during_probe_is_no_go(self):
        after = copy.deepcopy(self.phone)
        after['State']['StartedAt'] = 'restarted'
        with self.assertRaises(ValueError):
            self.exercise(inspections=[self.phone, self.enforcer, after, self.enforcer])

    def test_guard_drift_after_probe_is_no_go(self):
        calls = 0
        def fail(*args, **kwargs):
            nonlocal calls
            if str(ready.HERE / 'omni-host-guard.py') in args:
                calls += 1
                if calls == 2:
                    raise subprocess.CalledProcessError(1, 'host-guard')
            return self.fake_run(*args, **kwargs)
        with self.assertRaises(subprocess.CalledProcessError):
            self.exercise(run=fail)


class PolicyTests(unittest.TestCase):
    def setUp(self):
        self.env = patch.dict(os.environ, {'PROXY_IP': IP}, clear=True)
        self.env.start()
        self.addCleanup(self.env.stop)

    def test_empty_chain_rejected_even_when_jump_exists(self):
        with patch.object(policy, 'chain_rules', return_value=[]):
            with self.assertRaises(ValueError):
                policy.check()

    def test_deleted_chain_command_failure_is_propagated(self):
        with patch.object(policy, 'run', side_effect=subprocess.CalledProcessError(1, 'iptables')):
            with self.assertRaises(subprocess.CalledProcessError):
                policy.check()

    def test_ipv6_install_failure_aborts_apply(self):
        calls = []
        def invoke(*args, **kwargs):
            calls.append(args)
            if args[0] == 'ip6tables-restore':
                raise subprocess.CalledProcessError(1, 'ip6tables-restore')
            return ''
        with patch.object(policy, 'run', side_effect=invoke):
            with self.assertRaises(subprocess.CalledProcessError):
                policy.apply()
        self.assertFalse(any(args[0] == 'ip' for args in calls))

    def test_unexpected_allow_rule_rejected(self):
        expected = next(iter(policy.desired().values()))
        with patch.object(policy, 'chain_rules', return_value=['-A OMNI_EGRESS -j RETURN'] + expected):
            with self.assertRaises(ValueError):
                policy.check()

    def test_host_guard_rejects_private_or_injected_endpoint(self):
        for address in ['127.0.0.1', '10.0.0.1', '1.2.3.4; accept', '::1']:
            with self.subTest(address=address), self.assertRaises(ValueError):
                guard.endpoint(address, '1080')


@unittest.skipIf(os.name == 'nt', 'shell contract is exercised on the ARM Linux worker')
class ShellContractTests(unittest.TestCase):
    def exercise(self, output, status):
        with tempfile.TemporaryDirectory() as directory:
            fake = Path(directory) / 'python3'
            fake.write_text('#!/bin/sh\nprintf "%s\\n" "' + output + '"\nexit ' + str(status) + '\n')
            fake.chmod(0o755)
            env = {**os.environ, 'PATH': directory + ':/usr/bin:/bin',
                   'SERIAL': 'serial123', 'PROXY_IP': IP, 'PROXY_PORT': '1080'}
            return subprocess.run(['bash', str(REPO / 'scripts/worker/omni-ready.sh'), PHONE],
                                  env=env, text=True, capture_output=True)

    def test_success_exit_without_evidence_is_no_go(self):
        result = self.exercise('', 0)
        self.assertNotEqual(result.returncode, 0)
        self.assertTrue(result.stdout.startswith('OMNI_READY=0'))

    def test_failed_tool_cannot_claim_go(self):
        result = self.exercise('OMNI_READY=1', 1)
        self.assertNotEqual(result.returncode, 0)
        self.assertTrue(result.stdout.startswith('OMNI_READY=0'))

    def test_tool_crash_is_binary_no_go(self):
        result = self.exercise('', 127)
        self.assertNotEqual(result.returncode, 0)
        self.assertTrue(result.stdout.startswith('OMNI_READY=0'))

    def test_verified_success_is_binary_go(self):
        result = self.exercise('OMNI_READY=1', 0)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout.strip(), 'OMNI_READY=1')


if __name__ == '__main__':
    unittest.main()
