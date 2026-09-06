#!/usr/bin/env python3
"""Host-owned default deny for Omni bridges; Android cannot change this table."""
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path('/run/realomni-guard')
TABLE = 'realomni_guard'


def run(*args, input=None):
    return subprocess.run(args, input=input, text=True, capture_output=True,
                          check=True, timeout=30).stdout


def bridge(name):
    if not re.fullmatch(r'omni-phone-[a-z0-9_-]{1,48}', name):
        raise ValueError('invalid phone name')
    return 'omni' + hashlib.sha256(name.encode()).hexdigest()[:11]


def endpoint(ip, port):
    address = ipaddress.IPv4Address(ip)
    if not address.is_global or not 1 <= int(port) <= 65535:
        raise ValueError('a public IPv4 proxy endpoint and valid port are required')
    return str(address), int(port)


def rules(assignments):
    lines = [f'table inet {TABLE} {{',
             'chain input { type filter hook input priority -10; policy accept;',
             'iifname "omni*" counter drop', '}',
             'chain forward { type filter hook forward priority -10; policy accept;']
    for name, value in sorted(assignments.items()):
        ip, port = endpoint(*value)
        lines.append(f'iifname "{bridge(name)}" ip daddr {ip} tcp dport {port} accept')
    # Includes IPv6, UDP, private addresses and direct Internet connections.
    lines += ['iifname "omni*" counter drop', '}', '}']
    return '\n'.join(lines) + '\n'


def snapshot():
    return run('nft', '-s', 'list', 'table', 'inet', TABLE)


def apply(assignments):
    exists = subprocess.run(['nft', 'list', 'table', 'inet', TABLE],
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0
    source = (f'delete table inet {TABLE}\n' if exists else '') + rules(assignments)
    # Deletion and replacement form ONE atomic netlink transaction.
    run('nft', '-f', '-', input=source)
    (ROOT / 'expected.nft').write_text(snapshot())
    (ROOT / 'assignments.json').write_text(json.dumps(assignments))


def verify(name, ip, port):
    assignments = json.loads((ROOT / 'assignments.json').read_text())
    if assignments.get(name) != list(endpoint(ip, port)):
        raise ValueError('host guard assignment mismatch')
    if snapshot() != (ROOT / 'expected.nft').read_text():
        raise ValueError('host guard policy missing or changed')
    network = json.loads(run('docker', 'network', 'inspect', name))[0]
    if (network['Driver'] != 'bridge' or
            network.get('Options', {}).get('com.docker.network.bridge.name') != bridge(name)):
        raise ValueError('phone network does not use guarded bridge')


def main():
    import fcntl  # Linux-only locking; pure validation helpers are portable.
    if os.geteuid() != 0:
        raise ValueError('root required')
    ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (ROOT / 'lock').open('w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        command = sys.argv[1]
        if command == 'init':
            apply({})
        else:
            name, ip, port = sys.argv[2:5]
            bridge(name)
            ip, port = endpoint(ip, port)
            if command == 'prepare':
                assignments = json.loads((ROOT / 'assignments.json').read_text())
                assignments[name] = [ip, port]
                apply(assignments)
                exists = subprocess.run(['docker', 'network', 'inspect', name],
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0
                if not exists:
                    run('docker', 'network', 'create', '--driver', 'bridge',
                        '--opt', 'com.docker.network.bridge.name=' + bridge(name), name)
                verify(name, ip, port)
            elif command == 'check':
                verify(name, ip, port)
            else:
                raise ValueError('unknown command')
    print('HOST_GUARD=ok')


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        # Do not echo commands or configuration containing secrets.
        print('HOST_GUARD=0 reason=' + type(error).__name__, file=sys.stderr)
        sys.exit(1)
