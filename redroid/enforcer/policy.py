#!/usr/bin/env python3
"""Apply and inspect complete enforcer policy. Any error is no-go."""
import ipaddress
import os
import shlex
import subprocess
import sys


def run(*args, input=None):
    return subprocess.run(args, input=input, text=True, capture_output=True,
                          check=True, timeout=15).stdout.strip()


def settings():
    ip = str(ipaddress.IPv4Address(os.environ['PROXY_IP']))
    values = [int(os.environ.get(k, default)) for k, default in
              [('LOCAL_PORT', '12345'), ('DNS_PORT', '5353'),
               ('EGRESS_UID', '7777'), ('EGRESS_TABLE', '555')]]
    if not all(0 < n < 65536 for n in values):
        raise ValueError('invalid policy settings')
    return ip, *values


def desired():
    ip, port, dns, uid, table = settings()
    return {
        ('iptables', 'nat', 'OMNI_EGRESS'): [
            f'-A OMNI_EGRESS -d {ip}/32 -j RETURN',
            '-A OMNI_EGRESS -d 127.0.0.0/8 -j RETURN',
            f'-A OMNI_EGRESS -p tcp -j REDIRECT --to-ports {port}'],
        ('iptables', 'filter', 'OMNI_UDP'): [
            '-A OMNI_UDP -d 127.0.0.0/8 -j RETURN',
            '-A OMNI_UDP -o lo -j RETURN',
            '-A OMNI_UDP -p udp -j DROP'],
        ('ip6tables', 'filter', 'OMNI_IPV6'): [
            '-A OMNI_IPV6 -o lo -j RETURN', '-A OMNI_IPV6 -j DROP']}


def normalized(lines):
    return [shlex.split(line) for line in lines]


def chain_rules(tool, table, chain):
    return [line for line in run(tool, '-w', '5', '-t', table, '-S', chain).splitlines()
            if line.startswith('-A ')]


def jumps():
    _, _, dns, _, _ = settings()
    return [('iptables', 'nat', f'-p udp --dport 53 -j REDIRECT --to-ports {dns}'),
            ('iptables', 'nat', '-p tcp -j OMNI_EGRESS'),
            ('iptables', 'filter', '-p udp -j OMNI_UDP'),
            ('ip6tables', 'filter', '-j OMNI_IPV6')]


def apply():
    for (tool, table, chain), expected in desired().items():
        # iptables-restore commits each custom chain as a complete transaction.
        source = f'*{table}\n:{chain} - [0:0]\n-F {chain}\n' + '\n'.join(expected) + '\nCOMMIT\n'
        run(tool + '-restore', '-w', '5', '--noflush', input=source)
    # Put required hooks ahead of Android-owned rules; remove duplicate old hooks.
    for tool, table, spec in reversed(jumps()):
        tokens = shlex.split(spec)
        while subprocess.run([tool, '-w', '5', '-t', table, '-C', 'OUTPUT', *tokens],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0:
            run(tool, '-w', '5', '-t', table, '-D', 'OUTPUT', *tokens)
        run(tool, '-w', '5', '-t', table, '-I', 'OUTPUT', '1', *tokens)
    # This is required, never best-effort.
    run('ip6tables', '-w', '5', '-P', 'OUTPUT', 'DROP')
    _, _, _, uid, table = settings()
    routes = run('ip', '-4', 'route', 'show', 'table', 'all').splitlines()
    # Android flushes the default route briefly during netd restarts; report it
    # as a policy error instead of leaking a bare StopIteration.
    gateways = [line.split()[2] for line in routes if line.startswith('default via ')]
    if not gateways:
        raise ValueError('no default route to anchor the egress table')
    gateway = gateways[0]
    ipaddress.IPv4Address(gateway)
    run('ip', '-4', 'route', 'replace', 'default', 'via', gateway, 'dev', 'eth0', 'table', str(table))
    rule = f'9000: from all uidrange {uid}-{uid} lookup {table}'
    existing = [' '.join(line.split()) for line in run('ip', '-4', 'rule', 'list').splitlines()]
    if rule not in existing:
        run('ip', '-4', 'rule', 'add', 'pref', '9000', 'uidrange', f'{uid}-{uid}', 'lookup', str(table))
    check()


def check():
    for (tool, table, chain), expected in desired().items():
        if normalized(chain_rules(tool, table, chain)) != normalized(expected):
            raise ValueError('policy chain missing or changed')
    # iptables adds an explicit protocol match to --dport in canonical output.
    _, _, dns, uid, table = settings()
    required = {
        ('iptables', 'nat'): [f'-A OUTPUT -p udp -m udp --dport 53 -j REDIRECT --to-ports {dns}',
                              '-A OUTPUT -p tcp -j OMNI_EGRESS'],
        ('iptables', 'filter'): ['-A OUTPUT -p udp -j OMNI_UDP'],
        ('ip6tables', 'filter'): ['-A OUTPUT -j OMNI_IPV6']}
    for (tool, table_name), expected in required.items():
        actual = chain_rules(tool, table_name, 'OUTPUT')
        if normalized(actual[:len(expected)]) != normalized(expected):
            raise ValueError('policy hook missing or shadowed')
    if '-P OUTPUT DROP' not in run('ip6tables', '-w', '5', '-S', 'OUTPUT').splitlines():
        raise ValueError('IPv6 default deny missing')
    wanted = f'9000: from all uidrange {uid}-{uid} lookup {table}'
    if wanted not in [' '.join(line.split()) for line in run('ip', '-4', 'rule', 'list').splitlines()]:
        raise ValueError('proxy routing rule missing')
    if not run('ip', '-4', 'route', 'show', 'table', str(table)).startswith('default via '):
        raise ValueError('proxy route missing')


if __name__ == '__main__':
    try:
        import fcntl
        with open('/run/omni-policy.lock', 'w') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            {'apply': apply, 'check': check}[sys.argv[1]]()
        print('ENFORCER_POLICY=ok')
    except Exception as error:
        print('ENFORCER_POLICY=0 reason=' + type(error).__name__, file=sys.stderr)
        sys.exit(1)
