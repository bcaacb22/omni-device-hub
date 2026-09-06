#!/usr/bin/env python3
"""Infrastructure readiness: unknown, timeout and policy drift always mean 0."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

HERE = Path(__file__).resolve().parent


class ReadinessError(ValueError):
    pass


def run(*args, timeout=20):
    return subprocess.run(args, text=True, capture_output=True, check=True,
                          timeout=timeout).stdout.strip()


def inspect(name):
    return json.loads(run('docker', 'inspect', name))[0]


def epoch(info):
    return (info['Id'], info['State']['Pid'], info['State']['StartedAt'], info['RestartCount'])


def validate_attachment(phone, enforcer, name):
    for info in (phone, enforcer):
        if not info['State']['Running'] or info['State'].get('Paused'):
            raise ReadinessError('container not running')
        if info['HostConfig']['RestartPolicy']['Name'] != 'no':
            raise ReadinessError('independent automatic restart enabled')
    if phone['HostConfig']['NetworkMode'] != name:
        raise ReadinessError('unguarded network mode')
    if set(phone['NetworkSettings']['Networks']) != {name}:
        raise ReadinessError('unexpected additional network')
    if enforcer['HostConfig']['NetworkMode'] != 'container:' + phone['Id']:
        raise ReadinessError('enforcer attached to another container')
    a = os.readlink(f"/proc/{phone['State']['Pid']}/ns/net")
    b = os.readlink(f"/proc/{enforcer['State']['Pid']}/ns/net")
    if a != b:
        raise ReadinessError('enforcer namespace is stale')


def gate(name, serial, proxy, port):
    if not re.fullmatch(r'omni-phone-[a-z0-9_-]{1,48}', name):
        raise ReadinessError('invalid phone name')
    enforcer_name = 'omni-enf-' + name.removeprefix('omni-phone-')
    run('mountpoint', '-q', '/dev/binderfs')
    run('python3', str(HERE / 'omni-host-guard.py'), 'check', name, proxy, port)
    phone, enforcer = inspect(name), inspect(enforcer_name)
    validate_attachment(phone, enforcer, name)
    for key, value in [('sys.boot_completed', '1'), ('ro.product.model', 'Pixel 6'),
                       ('ro.hardware', 'oriole'), ('ro.build.tags', 'release-keys'),
                       ('ro.serialno', serial)]:
        if not value or run('docker', 'exec', name, 'getprop', key) != value:
            raise ReadinessError('phone prerequisite failed')
    run('docker', 'exec', enforcer_name, 'python3', '/usr/local/bin/policy.py', 'check')
    # Positive evidence only. Failed requests are not evidence of blocking.
    command = "(printf 'GET / HTTP/1.0\\r\\nHost: api.ipify.org\\r\\nConnection: close\\r\\n\\r\\n'; sleep 2) | toybox nc -4 -w 8 -W 8 api.ipify.org 80"
    observed = None
    for attempt in range(3):
        try:
            response = run('docker', 'exec', name, 'sh', '-c', command, timeout=25)
            body = response.splitlines()[-1].strip()
            if body == proxy:
                observed = body
                break
        except (subprocess.SubprocessError, IndexError):
            pass
        if attempt < 2:
            time.sleep(2)
    if observed != proxy:
        raise ReadinessError('assigned exit not verified')
    # Reject a restart or policy change while the network probe was in flight.
    phone_after, enforcer_after = inspect(name), inspect(enforcer_name)
    if epoch(phone) != epoch(phone_after) or epoch(enforcer) != epoch(enforcer_after):
        raise ReadinessError('container changed during readiness check')
    validate_attachment(phone_after, enforcer_after, name)
    run('python3', str(HERE / 'omni-host-guard.py'), 'check', name, proxy, port)
    run('docker', 'exec', enforcer_name, 'python3', '/usr/local/bin/policy.py', 'check')


def main():
    try:
        gate(sys.argv[1], os.environ['SERIAL'], os.environ['PROXY_IP'], os.environ['PROXY_PORT'])
    except Exception as error:
        # Never echo subprocess command/environment (which can contain secrets).
        reason = str(error).replace(' ', '_') if isinstance(error, ReadinessError) else type(error).__name__
        print('OMNI_READY=0 reason=' + reason)
        return 1
    print('OMNI_READY=1')
    return 0


if __name__ == '__main__':
    sys.exit(main())
