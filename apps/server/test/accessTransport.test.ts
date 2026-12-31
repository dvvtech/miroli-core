import { describe, expect, it } from "vitest";
import {
  ConcurrencyLimiter,
  evaluateHttpTransport,
  parseSessionCookie,
  selectPanelUrl,
  type HttpTransportFacts,
  type InterfaceAddress,
} from "../src/access/transport.js";

const ifaces = (addresses: string[]): Record<string, InterfaceAddress[] | undefined> => ({
  eth: addresses.map((address) => ({ address, internal: false, family: "IPv4" })),
});

describe("parseSessionCookie tri-state", () => {
  it("distinguishes absent, present and ambiguous", () => {
    expect(parseSessionCookie(undefined)).toEqual({ state: "absent" });
    expect(parseSessionCookie("other=1")).toEqual({ state: "absent" });
    expect(parseSessionCookie("miroli_session=abc")).toEqual({ state: "present", secret: "abc" });
    expect(parseSessionCookie("miroli_session=a; miroli_session=b")).toEqual({
      state: "invalid",
    });
    expect(parseSessionCookie("miroli_session=")).toEqual({ state: "invalid" });
    expect(parseSessionCookie("miroli_session=a b")).toEqual({ state: "invalid" });
    expect(parseSessionCookie("garbage-part")).toEqual({ state: "invalid" });
  });
});

describe("selectPanelUrl bind awareness", () => {
  it("loopback bind never yields a LAN QR url", () => {
    expect(
      selectPanelUrl({ interfaces: ifaces(["192.168.1.5"]), port: 3000, bindAddress: "127.0.0.1" }),
    ).toBeUndefined();
    expect(
      selectPanelUrl({ interfaces: ifaces(["192.168.1.5"]), port: 3000, bindAddress: "::1" }),
    ).toBeUndefined();
  });

  it("wildcard bind needs a sole address or an explicit one", () => {
    expect(
      selectPanelUrl({ interfaces: ifaces(["192.168.1.5"]), port: 3000, bindAddress: "0.0.0.0" }),
    ).toBe("http://192.168.1.5:3000/");
    expect(
      selectPanelUrl({
        interfaces: ifaces(["192.168.1.5", "10.0.0.5"]),
        port: 3000,
        bindAddress: "0.0.0.0",
      }),
    ).toBeUndefined();
    expect(
      selectPanelUrl({
        interfaces: ifaces(["192.168.1.5", "10.0.0.5"]),
        port: 3000,
        bindAddress: "0.0.0.0",
        explicitAddress: "10.0.0.5",
      }),
    ).toBe("http://10.0.0.5:3000/");
  });

  it("specific LAN bind pins the choice and must exist", () => {
    expect(
      selectPanelUrl({
        interfaces: ifaces(["192.168.1.5", "10.0.0.5"]),
        port: 3000,
        bindAddress: "10.0.0.5",
      }),
    ).toBe("http://10.0.0.5:3000/");
    expect(
      selectPanelUrl({
        interfaces: ifaces(["192.168.1.5"]),
        port: 3000,
        bindAddress: "172.16.0.9",
      }),
    ).toBeUndefined();
  });

  it("explicit address must belong to an interface and match a specific bind", () => {
    expect(
      selectPanelUrl({
        interfaces: ifaces(["192.168.1.5"]),
        port: 3000,
        bindAddress: "0.0.0.0",
        explicitAddress: "203.0.113.7",
      }),
    ).toBeUndefined();
    expect(
      selectPanelUrl({
        interfaces: ifaces(["192.168.1.5", "10.0.0.5"]),
        port: 3000,
        bindAddress: "192.168.1.5",
        explicitAddress: "10.0.0.5",
      }),
    ).toBeUndefined();
  });

  it("enumeration failure yields undefined instead of guessing", () => {
    const broken = {
      eth: [{ address: "192.168.1.5", internal: false, family: "IPv4" }],
    } as unknown as Record<string, InterfaceAddress[] | undefined>;
    Object.defineProperty(broken, "eth", {
      get() {
        throw new Error("boom");
      },
    });
    expect(
      selectPanelUrl({ interfaces: broken, port: 3000, bindAddress: "0.0.0.0" }),
    ).toBeUndefined();
  });
});

describe("evaluateHttpTransport loopback dev origin", () => {
  const facts = (overrides: Partial<HttpTransportFacts>): HttpTransportFacts => ({
    remoteAddress: "127.0.0.1",
    localAddress: "127.0.0.1",
    host: "127.0.0.1:3000",
    origin: "http://localhost:5173",
    backendPort: 3000,
    hostCount: 1,
    originCount: 1,
    ...overrides,
  });

  it("accepts the Vite-dev origin against the rewritten backend host (mutations)", () => {
    expect(evaluateHttpTransport(facts({}), { requireOrigin: true }).allowed).toBe(true);
  });

  it("still refuses foreign origins and non-loopback dev allowances", () => {
    expect(
      evaluateHttpTransport(facts({ origin: "http://evil.example" }), { requireOrigin: true })
        .allowed,
    ).toBe(false);
    expect(
      evaluateHttpTransport(
        facts({
          remoteAddress: "192.168.1.9",
          localAddress: "192.168.1.5",
          host: "192.168.1.5:3000",
        }),
        {
          requireOrigin: true,
        },
      ).allowed,
    ).toBe(false);
  });
});

describe("ConcurrencyLimiter", () => {
  it("sheds overload and always frees slots, including clear on shutdown", () => {
    const limiter = new ConcurrencyLimiter(2);
    expect(limiter.tryAcquire()).toBe(true);
    expect(limiter.tryAcquire()).toBe(true);
    expect(limiter.tryAcquire()).toBe(false);
    limiter.release();
    expect(limiter.tryAcquire()).toBe(true);
    expect(limiter.active).toBe(2);
    limiter.clear();
    expect(limiter.active).toBe(0);
    expect(limiter.tryAcquire()).toBe(true);
    limiter.release();
    limiter.release();
    expect(limiter.active).toBe(0);
  });
});
