#!/usr/bin/env python3
"""Explicitly destructive lifecycle acceptance, restricted to an EMPTY ARM phone.

Run as root with: accept_arm_safety.py --empty-phone-acceptance omni-phone-a11 OUTPUT.json
Stops/restarts the managed phone service. Never use on a logged-in profile.
"""
import datetime
import json
from pathlib import Path
import re
import subprocess
import sys
import time

results = []
output = None


def run(*args, check=True, timeout=90):
    result = subprocess.run(args, text=True, capture_output=True, timeout=timeout)
    if check and result.returncode:
        raise RuntimeError('command failed: ' + args[0])
    return result


def record(name, **detail):
    row = {'test': name, 'passed': True, 'utc': datetime.datetime.now(datetime.timezone.utc).isoformat(), **detail}
    results.append(row)
    output.write_text(json.dumps(results, indent=2))
    print('PASS ' + name, flush=True)


def ready(phone):
    result = run('/usr/local/bin/omni-ready.sh', phone, check=False)
    return result.returncode == 0 and result.stdout.strip() == 'OMNI_READY=1'


def await_ready(phone):
    for _ in range(35):
        if ready(phone):
            return
        time.sleep(3)
    raise RuntimeError('phone never became ready')


def info(name):
    return json.loads(run('docker', 'inspect', name).stdout)[0]


def drops():
    data = json.loads(run('nft', '-j', 'list', 'table', 'inet', 'realomni_guard').stdout)
    return sum(expr['counter']['packets'] for item in data['nftables']
               if item.get('rule', {}).get('chain') == 'forward'
               for expr in item['rule']['expr'] if 'counter' in expr)


def main():
    global output
    if len(sys.argv) != 4 or sys.argv[1] != '--empty-phone-acceptance':
        raise RuntimeError('explicit empty-phone acceptance flag required')
    phone = sys.argv[2]
    if not re.fullmatch(r'omni-phone-[a-z0-9_-]{1,48}', phone):
        raise RuntimeError('invalid phone')
    output = Path(sys.argv[3])
    await_ready(phone)
    packages = run('docker', 'exec', phone, 'pm', 'list', 'packages', '-3').stdout.strip()
    if packages:
        raise RuntimeError('refusing lifecycle tests on a phone with third-party apps')
    # All managed phones must be this explicitly selected empty test phone.
    configs = list(Path('/etc/realomni/phones.d').glob('*.env'))
    if [p.stem for p in configs] != [phone]:
        raise RuntimeError('refusing to interrupt other managed phones')
    enforcer = 'omni-enf-' + phone.removeprefix('omni-phone-')
    for _ in range(3):
        if not ready(phone):
            raise RuntimeError('baseline readiness failed')
    record('baseline_three_positive_checks')
    before = drops()
    probe = run('docker', 'run', '--rm', '--network', phone, 'curlimages/curl:latest',
                '-sS', '--connect-timeout', '2', '--max-time', '4', 'http://1.1.1.1', check=False)
    after = drops()
    if probe.returncode == 0 or after <= before:
        raise RuntimeError('host guard did not demonstrably drop direct traffic')
    record('host_guard_blocks_direct_traffic_without_enforcer', dropped_packets=after-before)

    test = 'omni-policy-acceptance'
    if run('docker', 'inspect', test, check=False).returncode == 0:
        raise RuntimeError('test container already exists')
    run('docker', 'run', '-d', '--name', test, '--restart', 'no', '--cap-add', 'NET_ADMIN',
        '-e', 'PROXY_IP=82.23.103.150', '-e', 'PROXY_PORT=7877', '--entrypoint', 'sleep',
        'omni-egress-enforcer:2', '180')
    def policy(action, check=True):
        return run('docker', 'exec', test, 'python3', '/usr/local/bin/policy.py', action, check=check)
    try:
        policy('apply')
        for table, chain in [('nat', 'OMNI_EGRESS'), ('filter', 'OMNI_UDP')]:
            run('docker', 'exec', test, 'iptables', '-t', table, '-F', chain)
            if policy('check', check=False).returncode == 0:
                raise RuntimeError('empty chain was accepted')
            policy('apply')
            policy('check')
            record('empty_' + chain + '_rejected_and_rebuilt')
        run('docker', 'exec', test, 'ip6tables', '-F', 'OMNI_IPV6')
        if policy('check', check=False).returncode == 0:
            raise RuntimeError('empty IPv6 chain accepted')
        policy('apply')
        policy('check')
        record('empty_IPv6_chain_rejected_and_rebuilt')
    finally:
        run('docker', 'rm', '-f', test, check=False)

    run('docker', 'stop', '-t', '2', enforcer)
    if ready(phone):
        raise RuntimeError('stopped enforcer passed readiness')
    for _ in range(20):
        if not info(phone)['State']['Running']:
            break
        time.sleep(2)
    if info(phone)['State']['Running']:
        raise RuntimeError('supervisor left phone running')
    record('stopped_enforcer_returns_zero_and_supervisor_stops_phone')
    run('systemctl', 'restart', 'omni-phones')
    await_ready(phone)
    record('explicit_restart_restores_ready')

    run('docker', 'restart', '-t', '2', phone)
    if ready(phone):
        raise RuntimeError('independent phone restart passed readiness')
    for _ in range(20):
        if not info(phone)['State']['Running']:
            break
        time.sleep(2)
    if info(phone)['State']['Running']:
        raise RuntimeError('supervisor left restarted phone running')
    record('independent_phone_restart_returns_zero_and_stops')
    run('systemctl', 'restart', 'omni-phones')
    await_ready(phone)
    record('final_ready_after_lifecycle_tests')


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        if output is not None:
            results.append({'test': 'acceptance_interrupted', 'passed': False, 'reason': str(error)})
            output.write_text(json.dumps(results, indent=2))
        print('ACCEPTANCE=failed ' + str(error), file=sys.stderr)
        sys.exit(1)
