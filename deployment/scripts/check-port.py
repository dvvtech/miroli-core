#!/usr/bin/env python3
"""TCP listener check (R2-F4).

A successful TCP connect proves something is listening, even if it
never speaks HTTP (where curl would merely time out). Tries IPv4
loopback and IPv6 loopback so wildcard and dual-stack listeners are
both seen. Prints and exits:

  listening  (0)  a connect succeeded on either family
  free       (1)  every attempt was refused
  unknown    (2)  anything else (cannot prove the port is free)
"""
import socket
import sys


def attempt(family, address):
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
        # No IPv6 stack on this host is not evidence about the port.
        if exc.errno in (97, 99, 10047, 10065):
            return "unavailable"
        return "unknown"
    finally:
        sock.close()


def main(argv):
    port = int(argv[1]) if len(argv) > 1 else 3000
    results = [attempt(socket.AF_INET, ("127.0.0.1", port))]
    try:
        results.append(attempt(socket.AF_INET6, ("::1", port)))
    except OSError:
        pass
    if "listening" in results:
        print("listening")
        return 0
    usable = [result for result in results if result != "unavailable"]
    if usable and all(result == "refused" for result in usable):
        print("free")
        return 1
    print("unknown")
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
