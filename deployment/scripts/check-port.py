#!/usr/bin/env python3
"""TCP port availability check (R2-F4, R3-F2).

Usage: check-port.py <host> <port>   (defaults 0.0.0.0 3000)

The check is a real, brief bind/listen attempt at exactly the
address the Backend will use — so a listener on 127.0.0.2 blocks a
0.0.0.0 bind just like it blocks the real Backend, while a listener
on some other loopback address does not block a loopback bind.
SO_REUSEPORT is never set (that would bypass an existing listener),
and the diagnostic socket is closed immediately.

Prints and exits:
  listening  (0)  binding the target address failed with EADDRINUSE
  free       (1)  every applicable bind succeeded (socket closed)
  unknown    (2)  any other error — availability cannot be proven
"""
import errno
import socket
import sys


def try_bind(family, address):
    try:
        sock = socket.socket(family, socket.SOCK_STREAM)
    except OSError:
        return "unavailable"
    try:
        sock.bind(address)
        sock.listen(1)
        return "free"
    except OSError as exc:
        if exc.errno == errno.EADDRINUSE:
            return "listening"
        if exc.errno in (getattr(errno, "EAFNOSUPPORT", 97), getattr(errno, "EADDRNOTAVAIL", 99)):
            return "unavailable"
        return "unknown"
    finally:
        sock.close()


def try_connect(family, address):
    try:
        sock = socket.socket(family, socket.SOCK_STREAM)
    except OSError:
        return "unavailable"
    sock.settimeout(2)
    try:
        sock.connect(address)
        return "listening"
    except ConnectionRefusedError:
        return "refused"
    except OSError as exc:
        if exc.errno in (97, 99, 10047, 10065):
            return "unavailable"
        return "unknown"
    finally:
        sock.close()


def main(argv):
    host = argv[1] if len(argv) > 1 else "0.0.0.0"
    port = int(argv[2]) if len(argv) > 2 else 3000
    results = []

    def add(result):
        if result not in results:
            results.append(result)

    probe_targets = []
    if host in ("0.0.0.0", "::", ""):
        add(try_bind(socket.AF_INET, ("0.0.0.0", port)))
        # Dual-stack wildcard: binding :: also covers v4 on Linux, and
        # fails when a v4 listener holds the port. A host without IPv6
        # yields "unavailable" and does not mask the v4 result.
        try:
            add(try_bind(socket.AF_INET6, ("::", port)))
        except OSError:
            add("unavailable")
        # Connect probes as a second mechanism (some platforms permit
        # overlapping binds the way Linux does not): loopback plus
        # this host's own interface addresses.
        probe_targets = [(socket.AF_INET, ("127.0.0.1", port)), (socket.AF_INET6, ("::1", port))]
        try:
            v4_seen = 0
            for info in socket.getaddrinfo(socket.gethostname(), port, type=socket.SOCK_STREAM):
                if info[0] == socket.AF_INET:
                    if v4_seen >= 4:
                        continue
                    v4_seen += 1
                probe_targets.append((info[0], info[4]))
        except OSError:
            pass
        # Deduplicate (hostname resolution often repeats loopback).
        probe_targets = list(dict.fromkeys(probe_targets))
    else:
        try:
            infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
        except OSError:
            print("unknown")
            return 2
        seen = set()
        for family, _type, _proto, _canon, sockaddr in infos:
            key = (family, sockaddr)
            if key in seen:
                continue
            seen.add(key)
            add(try_bind(family, sockaddr))
            probe_targets.append((family, sockaddr))

    if "listening" in results:
        print("listening")
        return 0
    # Bind looked free everywhere: a successful connect to any target
    # address still proves a listener (platforms with lax overlapping
    # binds). Refused probes confirm free; anything else is unknown.
    probe_results = {try_connect(family, addr) for family, addr in probe_targets}
    if "listening" in probe_results:
        print("listening")
        return 0
    usable = [r for r in results if r != "unavailable"]
    probes_usable = [r for r in probe_results if r != "unavailable"]
    if (
        usable
        and all(r == "free" for r in usable)
        and probes_usable
        and all(r == "refused" for r in probes_usable)
    ):
        print("free")
        return 1
    print("unknown")
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
