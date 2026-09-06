#!/usr/bin/env python3
"""Answer the phone's UDP DNS queries over TCP so they travel through the proxy.

The enforcer sends all TCP into gost, so a DNS query made over TCP exits via
the assigned proxy like everything else. UDP has no proxy path, so plain UDP DNS
would have to go out the host directly -- a query stream leaving the wrong IP.
This relay closes that hole: it accepts the UDP query the resolver already sends,
re-issues it over TCP (RFC 1035 length-prefixed), and returns the answer.
"""
import socket
import struct
import sys
import threading

LISTEN_PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 5353
UPSTREAM = (sys.argv[2] if len(sys.argv) > 2 else "1.1.1.1", 53)
TIMEOUT = 8


def resolve_over_tcp(query):
    with socket.create_connection(UPSTREAM, TIMEOUT) as tcp:
        tcp.sendall(struct.pack("!H", len(query)) + query)
        header = b""
        while len(header) < 2:
            chunk = tcp.recv(2 - len(header))
            if not chunk:
                return None
            header += chunk
        remaining = struct.unpack("!H", header)[0]
        body = b""
        while len(body) < remaining:
            chunk = tcp.recv(remaining - len(body))
            if not chunk:
                return None
            body += chunk
        return body


def serve_one(sock, query, client):
    try:
        answer = resolve_over_tcp(query)
        if answer:
            sock.sendto(answer, client)
    except Exception:
        pass  # a dropped query is retried by the resolver; never crash the relay


def main():
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    # OUTPUT REDIRECT targets loopback. Binding explicitly preserves the reverse
    # conntrack tuple; a wildcard socket can reply from the phone's bridge IP,
    # which Android rejects as a response from the wrong DNS server.
    sock.bind(("127.0.0.1", LISTEN_PORT))
    print(f"DNS_RELAY_LISTENING port={LISTEN_PORT} upstream={UPSTREAM[0]}", flush=True)
    while True:
        try:
            query, client = sock.recvfrom(4096)
        except OSError:
            continue
        threading.Thread(target=serve_one, args=(sock, query, client), daemon=True).start()


if __name__ == "__main__":
    main()
