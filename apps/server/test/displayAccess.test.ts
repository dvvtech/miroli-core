import type { DisplayState } from "@miroli/shared";
import { describe, expect, it, vi } from "vitest";
import { matchesSocketSession } from "../src/display/access.js";
import { parseDevDisplayIps } from "../src/config.js";
import {
  attachDisplayDelivery,
  evaluateSocketTransport,
  isLoopbackIp,
  normalizeIpAddress,
  resolveClientKind,
  type DisplayStateService,
  type SocketTransportFacts,
} from "../src/display/index.js";

const BACKEND_PORT = 49152;

function facts(overrides: Partial<SocketTransportFacts> = {}): SocketTransportFacts {
  return {
    remoteAddress: "127.0.0.1",
    localAddress: "127.0.0.1",
    host: `127.0.0.1:${BACKEND_PORT}`,
    origin: undefined,
    backendPort: BACKEND_PORT,
    devDisplayIps: [],
    ...overrides,
  };
}

describe("normalizeIpAddress", () => {
  it.each([
    ["127.0.0.1", "127.0.0.1"],
    ["192.168.1.50", "192.168.1.50"],
    ["::1", "::1"],
    ["0:0:0:0:0:0:0:1", "::1"],
    ["::ffff:127.0.0.1", "127.0.0.1"],
    ["::FFFF:7F00:1", "127.0.0.1"],
    ["::ffff:192.168.1.50", "192.168.1.50"],
    ["fe80::1", "fe80::1"],
  ])("normalizes %s", (input, expected) => {
    expect(normalizeIpAddress(input)).toBe(expected);
  });

  it.each([
    undefined,
    null,
    42,
    "",
    "  ",
    "localhost",
    "999.1.1.1",
    "127.0.0",
    "::ffff:999.1.1.1",
    "1.2.3.4.5",
    "::::",
    "1::2::3",
    "99999:1",
  ])("rejects %j", (input) => {
    expect(normalizeIpAddress(input)).toBeUndefined();
  });
});

describe("isLoopbackIp", () => {
  it.each([
    ["127.0.0.1", true],
    ["127.0.0.2", true],
    ["127.255.255.254", true],
    ["::1", true],
    ["128.0.0.1", false],
    ["192.168.1.1", false],
    ["::ffff:127.0.0.1", false],
    ["fe80::1", false],
  ])("%s -> %s", (ip, expected) => {
    expect(isLoopbackIp(ip)).toBe(expected);
  });
});

describe("evaluateSocketTransport", () => {
  it("admits a direct loopback client without Origin (local Node client)", () => {
    expect(evaluateSocketTransport(facts())).toEqual({ allowed: true, displayEligible: true });
  });

  it("admits a direct loopback browser client with a matching Origin", () => {
    expect(evaluateSocketTransport(facts({ origin: `http://127.0.0.1:${BACKEND_PORT}` }))).toEqual({
      allowed: true,
      displayEligible: true,
    });
  });

  it("supports localhost and [::1] authorities on the backend port", () => {
    expect(
      evaluateSocketTransport(
        facts({ host: `localhost:${BACKEND_PORT}`, origin: `http://localhost:${BACKEND_PORT}` }),
      ),
    ).toEqual({ allowed: true, displayEligible: true });
    expect(
      evaluateSocketTransport(
        facts({
          remoteAddress: "::1",
          host: `[::1]:${BACKEND_PORT}`,
          origin: `http://[::1]:${BACKEND_PORT}`,
        }),
      ),
    ).toEqual({ allowed: true, displayEligible: true });
  });

  it("unwraps IPv4-mapped IPv6 remote addresses", () => {
    expect(evaluateSocketTransport(facts({ remoteAddress: "::ffff:127.0.0.1" }))).toEqual({
      allowed: true,
      displayEligible: true,
    });
  });

  it.each([
    ["evil https origin", { origin: "https://evil.example" }],
    ["null origin", { origin: "null" }],
    ["origin on another port", { origin: "http://127.0.0.1:9999" }],
    ["origin hostname differs from Host", { origin: `http://localhost:${BACKEND_PORT}` }],
    ["https loopback origin", { origin: `https://127.0.0.1:${BACKEND_PORT}` }],
    [
      "multiple origins",
      { origin: `http://127.0.0.1:${BACKEND_PORT}, http://127.0.0.1:${BACKEND_PORT}` },
    ],
    ["origin with a path", { origin: `http://127.0.0.1:${BACKEND_PORT}/x` }],
    ["origin array", { origin: [`http://127.0.0.1:${BACKEND_PORT}`] }],
  ])("denies %s", (_label, overrides) => {
    const decision = evaluateSocketTransport(facts(overrides));
    expect(decision.allowed).toBe(false);
    expect(decision.displayEligible).toBe(false);
  });

  it.each([
    ["foreign domain Host", { host: "evil.example:3000" }],
    ["Host on a foreign port", { host: "127.0.0.1:9999" }],
    ["missing Host", { host: undefined }],
    ["ambiguous Host", { host: `127.0.0.1:${BACKEND_PORT}, evil.example` }],
    ["Host with credentials", { host: `user@127.0.0.1:${BACKEND_PORT}` }],
    ["Host array", { host: [`127.0.0.1:${BACKEND_PORT}`] }],
  ])("denies %s", (_label, overrides) => {
    expect(evaluateSocketTransport(facts(overrides)).allowed).toBe(false);
  });

  it("denies a non-loopback remote address even with loopback Host/Origin", () => {
    const decision = evaluateSocketTransport(
      facts({
        remoteAddress: "192.168.1.50",
        origin: `http://127.0.0.1:${BACKEND_PORT}`,
      }),
    );
    expect(decision).toMatchObject({ allowed: false, displayEligible: false });
  });

  it("denies when the actual backend port is unknown", () => {
    expect(evaluateSocketTransport(facts({ backendPort: undefined })).allowed).toBe(false);
  });

  it("accepts the standard HTTP port without an explicit port", () => {
    expect(
      evaluateSocketTransport(
        facts({ host: "127.0.0.1", origin: "http://127.0.0.1", backendPort: 80 }),
      ),
    ).toEqual({ allowed: true, displayEligible: true });
  });

  it("treats the display Vite port as display-eligible through the local proxy", () => {
    expect(
      evaluateSocketTransport(facts({ host: "localhost:5174", origin: "http://localhost:5174" })),
    ).toEqual({ allowed: true, displayEligible: true });
    expect(evaluateSocketTransport(facts({ host: "127.0.0.1:5174" }))).toEqual({
      allowed: true,
      displayEligible: true,
    });
  });

  it("allows the panel Vite transport but never as a display source", () => {
    expect(
      evaluateSocketTransport(facts({ host: "127.0.0.1:5173", origin: "http://127.0.0.1:5173" })),
    ).toEqual({ allowed: true, displayEligible: false });
    expect(evaluateSocketTransport(facts({ host: "127.0.0.1:5173" }))).toEqual({
      allowed: true,
      displayEligible: false,
    });
  });

  it("denies an arbitrary loopback port that is neither backend nor Vite", () => {
    expect(evaluateSocketTransport(facts({ host: "127.0.0.1:7777" })).allowed).toBe(false);
  });

  describe("development display IPs", () => {
    const lan = "192.168.1.50";
    const mirror = "192.168.1.10";
    const direct = {
      remoteAddress: lan,
      localAddress: mirror,
      host: `${mirror}:${BACKEND_PORT}`,
      origin: `http://${mirror}:${BACKEND_PORT}`,
      devDisplayIps: [lan],
    };

    it("validates the mirror address separately from the listed client", () => {
      expect(evaluateSocketTransport(facts(direct))).toEqual({
        allowed: true,
        displayEligible: true,
      });
      const clientHost = `${lan}:${BACKEND_PORT}`;
      for (const change of [
        { host: clientHost, origin: `http://${clientHost}` },
        { host: `localhost:${BACKEND_PORT}`, origin: `http://localhost:${BACKEND_PORT}` },
        { origin: undefined },
        { localAddress: undefined },
      ]) {
        expect(evaluateSocketTransport(facts({ ...direct, ...change })).allowed).toBe(false);
      }
    });

    it("matches the destination on a dual-stack development listener", () => {
      expect(
        evaluateSocketTransport(
          facts({ ...direct, localAddress: `::ffff:${mirror}`, remoteAddress: `::ffff:${lan}` }),
        ).allowed,
      ).toBe(true);
    });

    it("admits an exact listed IP on a direct backend connection", () => {
      expect(
        evaluateSocketTransport(
          facts({
            remoteAddress: lan,
            localAddress: lan,
            origin: `http://${lan}:${BACKEND_PORT}`,
            host: `${lan}:${BACKEND_PORT}`,
            devDisplayIps: [lan],
          }),
        ),
      ).toEqual({ allowed: true, displayEligible: true });
    });

    it("matches a listed mapped address", () => {
      expect(
        evaluateSocketTransport(
          facts({
            remoteAddress: lan,
            localAddress: lan,
            origin: `http://${lan}:${BACKEND_PORT}`,
            host: `${lan}:${BACKEND_PORT}`,
            devDisplayIps: [`::ffff:${lan}`],
          }),
        ).allowed,
      ).toBe(true);
    });

    it("denies the same IP when it is not listed", () => {
      expect(
        evaluateSocketTransport(facts({ remoteAddress: lan, host: `${lan}:${BACKEND_PORT}` }))
          .allowed,
      ).toBe(false);
    });

    it("never admits a listed IP through a Vite port or to a foreign Host", () => {
      expect(
        evaluateSocketTransport(
          facts({ remoteAddress: lan, host: `${lan}:5174`, devDisplayIps: [lan] }),
        ).allowed,
      ).toBe(false);
      expect(
        evaluateSocketTransport(
          facts({ remoteAddress: lan, host: "evil.example:3000", devDisplayIps: [lan] }),
        ).allowed,
      ).toBe(false);
    });

    it("grants nothing for a neighbouring unlisted address", () => {
      expect(
        evaluateSocketTransport(
          facts({
            remoteAddress: "192.168.1.51",
            host: `192.168.1.51:${BACKEND_PORT}`,
            devDisplayIps: [lan],
          }),
        ).allowed,
      ).toBe(false);
    });
  });
});

describe("transport continuity", () => {
  it("binds subsequent polling and upgrade requests to the original endpoint pair", () => {
    const opening = facts();
    const upgrade = facts({
      origin: `http://127.0.0.1:${BACKEND_PORT}`,
      remoteAddress: "::ffff:127.0.0.1",
    });
    expect(matchesSocketSession(opening, upgrade)).toBe(true);
    for (const changed of [
      facts({ host: "127.0.0.1:5173" }),
      facts({ host: "127.0.0.1:5174" }),
      facts({ remoteAddress: "127.0.0.2" }),
      facts({ localAddress: "127.0.0.2" }),
    ]) {
      expect(evaluateSocketTransport(changed).allowed).toBe(true);
      expect(matchesSocketSession(opening, changed)).toBe(false);
    }
  });

  it("rejects malformed hosts and origins including the default port case", () => {
    for (const host of ["[localhost]", "[127.0.0.1]", "localhost:", "::1"]) {
      expect(evaluateSocketTransport(facts({ backendPort: 80, host })).allowed).toBe(false);
      expect(
        evaluateSocketTransport(
          facts({ backendPort: 80, host: "localhost", origin: "http://" + host }),
        ).allowed,
      ).toBe(false);
    }
  });
});

describe("resolveClientKind", () => {
  it("accepts exactly one known kind", () => {
    expect(resolveClientKind("display", "/socket.io/?kind=display&EIO=4")).toBe("display");
    expect(resolveClientKind("control-panel", "/socket.io/?kind=control-panel")).toBe(
      "control-panel",
    );
  });

  it("falls back to the parsed query when no raw URL is available", () => {
    expect(resolveClientKind("display", undefined)).toBe("display");
  });

  it.each([
    ["mixed scalar and array", "display", "/socket.io/?kind=display&kind[]=display"],
    ["missing in the raw URL", "display", "/socket.io/?EIO=4"],
    ["duplicate same value", "display", "/socket.io/?kind=display&kind=display"],
    ["duplicate mixed values", "control-panel", "/socket.io/?kind=display&kind=control-panel"],
    ["array query value", ["display", "display"], "/socket.io/?kind=display&kind=display"],
    ["object query value", { kind: "display" }, undefined],
    ["unknown kind", "tv", "/socket.io/?kind=tv"],
    ["empty kind", "", "/socket.io/?kind="],
    ["missing kind", undefined, "/socket.io/?EIO=4"],
    ["numeric kind", 1, undefined],
  ])("rejects %s", (_label, queryKind, rawUrl) => {
    expect(resolveClientKind(queryKind, rawUrl)).toBeUndefined();
  });
});

describe("parseDevDisplayIps", () => {
  it("returns nothing outside development", () => {
    const env = { MIROLI_DEV_DISPLAY_IPS: "192.168.1.50" } as NodeJS.ProcessEnv;
    expect(parseDevDisplayIps({ ...env, NODE_ENV: "production" })).toEqual([]);
    expect(parseDevDisplayIps({ ...env, NODE_ENV: "test" })).toEqual([]);
    expect(parseDevDisplayIps(env)).toEqual([]);
  });

  it("parses exact addresses in development and drops invalid entries", () => {
    expect(
      parseDevDisplayIps({
        NODE_ENV: "development",
        MIROLI_DEV_DISPLAY_IPS: " 192.168.1.50, ::ffff:10.0.0.8 , bogus, 192.168.1.50, 999.1.1.1 ",
      } as NodeJS.ProcessEnv),
    ).toEqual(["192.168.1.50", "10.0.0.8"]);
  });

  it("returns an empty list for an unset variable", () => {
    expect(parseDevDisplayIps({ NODE_ENV: "development" } as NodeJS.ProcessEnv)).toEqual([]);
  });
});

const STREAM = "a9a0ff3b-e90b-4183-b9a0-3fc62719c803";

function ready(sequence: number): DisplayState {
  return {
    status: "ready",
    streamId: STREAM,
    sequence,
    revision: 8,
    language: "ru-RU",
    timeZone: "Europe/Moscow",
    rotation: 0,
    page: {
      id: "83bf1634-35fe-4fd7-9523-65b0617d0186",
      background: { color: "#000000" },
      widgets: [],
    },
  };
}

describe("attachDisplayDelivery", () => {
  function fakeSocket() {
    const listeners = new Map<string, () => void>();
    return {
      emitted: [] as DisplayState[],
      emit: vi.fn((...args: [event: string, state: DisplayState]) => args.length >= 0),
      once: vi.fn((event: string, listener: () => void) => {
        listeners.set(event, listener);
      }),
      off: vi.fn((event: string, listener: () => void) => {
        if (listeners.get(event) === listener) listeners.delete(event);
      }),
      connected: true,
      disconnect: () => listeners.get("disconnect")?.(),
      listeners,
    };
  }

  function stubService(opts: {
    duringSubscribe?: (listener: (state: DisplayState) => void) => void;
    snapshot: DisplayState;
  }): {
    service: DisplayStateService;
    listener: () => (state: DisplayState) => void;
    unsubscribed: () => number;
  } {
    let captured: ((state: DisplayState) => void) | undefined;
    let unsubscribes = 0;
    const service: DisplayStateService = {
      getSnapshot: () => opts.snapshot,
      subscribe: (listener) => {
        captured = listener;
        opts.duringSubscribe?.(listener);
        return () => {
          unsubscribes += 1;
        };
      },
      selectPage: () => "not-ready",
      nextPage: () => "not-ready",
      previousPage: () => "not-ready",
      getCurrentPageId: () => undefined,
      destroy: () => undefined,
    };
    return {
      service,
      listener: () => {
        if (!captured) throw new Error("not subscribed");
        return captured;
      },
      unsubscribed: () => unsubscribes,
    };
  }

  it("sends the snapshot read in the same tick as subscribing, exactly once", () => {
    const socket = fakeSocket();
    const emittedStates: DisplayState[] = [];
    socket.emit.mockImplementation((...args) => {
      emittedStates.push(args[1]);
      return true;
    });
    const { service } = stubService({ snapshot: ready(1) });
    attachDisplayDelivery(socket as never, service, () => true);
    expect(emittedStates).toEqual([ready(1)]);
  });

  it("does not lose a change published while subscribing nor send it twice", () => {
    const socket = fakeSocket();
    const emittedStates: DisplayState[] = [];
    socket.emit.mockImplementation((...args) => {
      emittedStates.push(args[1]);
      return true;
    });
    // The service caches sequence 3 and notifies sequence 2 during
    // subscribe; the initial snapshot already includes sequence 3.
    const { service } = stubService({
      snapshot: ready(3),
      duringSubscribe: (listener) => listener(ready(2)),
    });
    attachDisplayDelivery(socket as never, service, () => true);
    expect(emittedStates.map((s) => s.sequence)).toEqual([3]);
  });

  it("suppresses repeats and keeps only the newest reentrant state", () => {
    const socket = fakeSocket();
    const emittedStates: DisplayState[] = [];
    const reentrant: { listener: ((state: DisplayState) => void) | undefined } = {
      listener: undefined,
    };
    socket.emit.mockImplementation((...args) => {
      const state = args[1];
      emittedStates.push(state);
      // While sequence 2 is being emitted, publish 3 and then 4 reentrantly.
      if (state.sequence === 2 && reentrant.listener) {
        reentrant.listener(ready(3));
        reentrant.listener(ready(4));
        reentrant.listener(ready(3));
      }
      return true;
    });
    const { service, listener } = stubService({ snapshot: ready(1) });
    attachDisplayDelivery(socket as never, service, () => true);
    reentrant.listener = listener();
    listener()(ready(2));
    listener()(ready(2));
    listener()(ready(4));
    expect(emittedStates.map((s) => s.sequence)).toEqual([1, 2, 4]);
  });

  it("stops at disconnect, unsubscribes once, and honours the admission check", () => {
    const socket = fakeSocket();
    const emittedStates: DisplayState[] = [];
    socket.emit.mockImplementation((...args) => {
      emittedStates.push(args[1]);
      return true;
    });
    const { service, listener, unsubscribed } = stubService({ snapshot: ready(1) });
    let admitted = true;
    const cleanup = attachDisplayDelivery(socket as never, service, () => admitted);
    listener()(ready(2));
    admitted = false;
    listener()(ready(3));
    admitted = true;
    socket.disconnect();
    listener()(ready(4));
    cleanup();
    cleanup();
    expect(emittedStates.map((s) => s.sequence)).toEqual([1, 2]);
    expect(unsubscribed()).toBe(1);
  });
});
