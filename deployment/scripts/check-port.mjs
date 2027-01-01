#!/usr/bin/env node
/**
 * TCP port availability check (R2-F4, R3-F2, R4-F2).
 *
 * Usage: node check-port.mjs <host> <port>   (defaults 0.0.0.0 3000)
 *
 * The check is a real, brief listen() with the same semantics as the
 * production Node.js server (node:net defaults: SO_REUSEADDR on,
 * reusePort OFF — never SO_REUSEPORT). That equivalence matters: a
 * port whose previous listener left a TIME_WAIT connection is
 * bindable by Node (its listen succeeds despite TIME_WAIT), so this
 * check must say "free" there too, while any live listener —
 * wildcard, specific interface address, loopback, IPv6 — makes the
 * bind fail with EADDRINUSE on the target HOST:PORT.
 *
 * No connect probes are needed for the verdict, and none are made:
 * an unreachable hostname address must never mask a proven listen.
 * The diagnostic server is closed immediately; nothing stays open.
 * Exit is via process.exitCode (not process.exit) so the verdict on
 * stdout is never truncated when piped.
 *
 * Prints and exits:
 *   listening  (0)  EADDRINUSE on an applicable address
 *   free       (1)  listen succeeded on every applicable address
 *   unknown    (2)  any other error — availability cannot be proven
 */
import { lookup } from "node:dns/promises";
import { createServer } from "node:net";

const host = process.argv[2] ?? "0.0.0.0";
const port = Number(process.argv[3] ?? 3000);

function tryListen(address) {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", (error) => {
      if (error && error.code === "EADDRINUSE") resolve("listening");
      else if (error && (error.code === "EADDRNOTAVAIL" || error.code === "EAFNOSUPPORT")) {
        resolve("unavailable");
      } else resolve("unknown");
    });
    server.listen(port, address, () => {
      server.close(() => resolve("free"));
    });
  });
}

async function main() {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.log("unknown");
    return 2;
  }
  const results = [];
  if (host === "0.0.0.0" || host === "::" || host === "") {
    results.push(await tryListen("0.0.0.0"));
    // Dual-stack wildcard: on Linux binding :: also covers IPv4 and
    // fails while any v4 listener holds the port. Hosts without IPv6
    // report "unavailable" and do not mask the IPv4 verdict.
    results.push(await tryListen("::"));
  } else {
    let addresses;
    try {
      addresses = await lookup(host, { all: true });
    } catch {
      console.log("unknown");
      return 2;
    }
    if (addresses.length === 0) {
      console.log("unknown");
      return 2;
    }
    for (const { address } of addresses) {
      results.push(await tryListen(address));
    }
  }

  if (results.includes("listening")) {
    console.log("listening");
    return 0;
  }
  const usable = results.filter((r) => r !== "unavailable");
  if (usable.length > 0 && usable.every((r) => r === "free")) {
    console.log("free");
    return 1;
  }
  console.log("unknown");
  return 2;
}

process.exitCode = await main();
