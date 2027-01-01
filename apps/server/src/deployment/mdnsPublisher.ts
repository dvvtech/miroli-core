/**
 * Minimal mDNS announcement for the configured panel hostname (MC-003J5B,
 * revised in MC-003J5C-R1).
 *
 * Mechanism: Debian 13 / Avahi 0.8 `avahi-publish-address -R` (avahi-utils)
 * registers one A record per process until terminated. This supervisor
 * keeps exactly ONE such process for the panel name (decision D15),
 * switching its IPv4 when the preferred address appears/disappears.
 * Failure here must never stop the real backend: it runs as its own
 * optional systemd unit beside it.
 *
 * Why `-R` and why one address (confirmed on the Pi, MC-003J5C-R1):
 * without `-R`, avahi-publish-address also publishes a reverse PTR
 * record for the address. Both LAN addresses already carry a PTR for
 * the system hostname (`dvv.local`), so ANY additional name published
 * without `-R` for either address fails with
 * "Failed to add address: Local name collision" — including an
 * unrelated diagnostic name, which proves the collision is the
 * per-address PTR, not another device owning the panel name and not
 * the forward name itself. With `-R` a single address establishes
 * cleanly; two `-R` publishers under one name also both established
 * on Avahi 0.8, but resolvers still returned one address, so D15
 * keeps exactly one active publication regardless.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { networkInterfaces } from "node:os";
import { isMainModule } from "./entrypoint.js";
import { localNetworkAddresses } from "../access/transport.js";
import { normalizeIpAddress } from "../display/access.js";
import { parsePanelExcludedAddresses, parsePanelHostname } from "../config.js";

export interface PublishHandle {
  kill(signal?: NodeJS.Signals): boolean;
  onExit(listener: () => void): void;
  /** Resolves once the process has exited (or failed to start). */
  exited: Promise<void>;
}

export interface MdnsPublisherDeps {
  hostname: string;
  /**
   * Currently eligible LAN IPv4 addresses (already filtered: no
   * loopback, no excluded Setup AP address). Selection of the single
   * published address happens in {@link selectPublishAddress}.
   */
  listAddresses: () => string[];
  /** Explicitly configured preferred IPv4 (MIROLI_PANEL_ADDRESS), if usable. */
  preferredAddress?: string | undefined;
  spawnPublish: (hostname: string, address: string) => PublishHandle;
  log?: (message: string) => void;
  retryDelayMs?: number;
}

/**
 * Chooses the single IPv4 to publish (D15), deterministically and
 * without flapping between interfaces:
 *
 * 1. the explicitly configured preferred address, when it currently
 *    exists among the eligible addresses;
 * 2. otherwise the currently published address, while it remains
 *    available (a newly appeared interface alone never moves the
 *    announcement);
 * 3. otherwise the first eligible address in sorted order — the same
 *    deterministic order `localNetworkAddresses` already returns;
 * 4. `undefined` when no eligible address exists (wait for a network).
 *
 * Returning to the preferred address after it reappears is rule 1 —
 * it deliberately outranks rule 2.
 */
export function selectPublishAddress(
  available: readonly string[],
  preferredAddress: string | undefined,
  currentAddress: string | undefined,
): string | undefined {
  const eligible = [...new Set(available)];
  if (preferredAddress !== undefined && eligible.includes(preferredAddress)) {
    return preferredAddress;
  }
  if (currentAddress !== undefined && eligible.includes(currentAddress)) {
    return currentAddress;
  }
  return [...eligible].sort()[0];
}

/** Arguments for one `avahi-publish-address` invocation (`-R`: no reverse PTR, see header). */
export function publishArgs(hostname: string, address: string): string[] {
  return ["-R", hostname, address];
}

/**
 * Single-publication supervisor.
 *
 * Invariants:
 * - at most one announcement process is active at any time;
 * - when the selected address changes, the old process is sent
 *   SIGTERM and its exit is awaited BEFORE the new address is
 *   announced, so publications never overlap;
 * - ticks arriving during a switch are coalesced: the desired
 *   address is recomputed from the interfaces once the old process
 *   has exited;
 * - exit/error callbacks from a superseded process (stale
 *   generation) never affect the current announcement;
 * - a crashed/conflicting announcement is retried under the SAME
 *   name and address after `retryDelayMs` — never renamed and never
 *   announced under a substitute name. Repeated collisions keep
 *   IPv4 access intact and only repeat the log line at the retry
 *   cadence (no fast restart loop).
 */
export class MdnsPublisher {
  readonly #deps: MdnsPublisherDeps;
  #current: { address: string; handle: PublishHandle; generation: number } | null = null;
  #failedAt = new Map<string, number>();
  #generation = 0;
  #switching: Promise<void> | null = null;
  #stopped = false;

  constructor(deps: MdnsPublisherDeps) {
    this.#deps = deps;
  }

  get activeAddresses(): string[] {
    return this.#current === null ? [] : [this.#current.address];
  }

  get activeAddress(): string | undefined {
    return this.#current?.address;
  }

  /** Resolves when no address switch is in flight (test seam). */
  async whenIdle(): Promise<void> {
    while (this.#switching !== null) {
      await this.#switching;
    }
  }

  tick(now = Date.now()): void {
    if (this.#stopped || this.#switching !== null) return;
    const desired = selectPublishAddress(
      this.#deps.listAddresses(),
      this.#deps.preferredAddress,
      this.#current?.address,
    );
    if (this.#current !== null && desired === this.#current.address) return;
    if (this.#current !== null) {
      this.#switchTo(desired);
      return;
    }
    if (desired === undefined) return;
    const retryDelay = this.#deps.retryDelayMs ?? 5_000;
    const failedAt = this.#failedAt.get(desired);
    if (failedAt !== undefined && now - failedAt < retryDelay) return;
    this.#spawn(desired);
  }

  #switchTo(desired: string | undefined): void {
    const old = this.#current;
    if (old === null) return;
    this.#current = null;
    this.#generation += 1;
    this.#deps.log?.(
      `announcement for ${old.address} superseded; stopping it before announcing ${desired ?? "nothing"}`,
    );
    old.handle.kill("SIGTERM");
    this.#switching = old.handle.exited.then(() => {
      this.#switching = null;
      if (!this.#stopped) this.tick();
    });
  }

  #spawn(address: string): void {
    let handle: PublishHandle;
    try {
      handle = this.#deps.spawnPublish(this.#deps.hostname, address);
    } catch (error) {
      this.#failedAt.set(address, Date.now());
      this.#deps.log?.(
        `could not announce ${this.#deps.hostname} at ${address}: ${error instanceof Error ? error.message : "unknown error"}`,
      );
      return;
    }
    this.#generation += 1;
    const generation = this.#generation;
    this.#current = { address, handle, generation };
    this.#failedAt.delete(address);
    this.#deps.log?.(`announcing ${this.#deps.hostname} at ${address}`);
    handle.onExit(() => {
      // Stale exit/error from a superseded process must not disturb
      // the current announcement or schedule a bogus retry.
      if (this.#current?.generation !== generation) return;
      this.#current = null;
      if (!this.#stopped) {
        this.#failedAt.set(address, Date.now());
        this.#deps.log?.(
          `announcement for ${address} ended; will retry the same name ${this.#deps.hostname}`,
        );
      }
    });
  }

  stop(): void {
    this.#stopped = true;
    this.#generation += 1;
    this.#current?.handle.kill("SIGTERM");
    this.#current = null;
    this.#failedAt.clear();
  }
}

function realSpawnPublish(hostname: string, address: string): PublishHandle {
  const child: ChildProcess = spawn("avahi-publish-address", publishArgs(hostname, address), {
    stdio: "inherit",
  });
  let resolveExited: () => void = () => undefined;
  const exited = new Promise<void>((resolve) => {
    resolveExited = resolve;
  });
  const listeners: Array<() => void> = [];
  let settled = false;
  const settle = (): void => {
    if (settled) return;
    settled = true;
    for (const listener of listeners.splice(0)) listener();
    resolveExited();
  };
  child.once("exit", settle);
  child.once("error", settle);
  return {
    kill: (signal) => child.kill(signal),
    onExit: (listener) => {
      if (settled) listener();
      else listeners.push(listener);
    },
    exited,
  };
}

export interface MdnsMainDeps {
  env: NodeJS.ProcessEnv;
  listInterfaces?: () => Record<string, unknown>;
  spawnPublish?: (hostname: string, address: string) => PublishHandle;
  log?: (message: string) => void;
  setIntervalFn?: typeof setInterval;
  clearIntervalFn?: typeof clearInterval;
  onSignal?: (signal: NodeJS.Signals, listener: () => void) => void;
  pollMs?: number;
  /** Test seam: resolve instead of waiting forever. */
  runUntilStopped?: boolean;
}

/**
 * Process entry point. No configured hostname -> success exit with no
 * announcements (the unit is simply inactive). An invalid hostname is a
 * startup error under the same name policy as the backend. Avahi being
 * unavailable only affects announcements; this process logs and retries.
 * The published IPv4 is the explicit `MIROLI_PANEL_ADDRESS` when that
 * address currently exists on an eligible interface, else one
 * deterministically chosen eligible address (see
 * {@link selectPublishAddress}); excluded (Setup AP) and loopback
 * addresses are never published.
 */
export function main(deps: MdnsMainDeps): number {
  const log = deps.log ?? ((message: string) => console.log(message));
  const hostname = parsePanelHostname(deps.env.MIROLI_PANEL_HOSTNAME);
  if (hostname === undefined) {
    log("MIROLI_PANEL_HOSTNAME is not set; nothing to announce");
    return 0;
  }
  const excluded = new Set(parsePanelExcludedAddresses(deps.env.MIROLI_PANEL_EXCLUDED_ADDRESSES));
  const preferredRaw = deps.env.MIROLI_PANEL_ADDRESS?.trim();
  const preferredAddress =
    preferredRaw === undefined || preferredRaw === ""
      ? undefined
      : normalizeIpAddress(preferredRaw);
  if (preferredRaw !== undefined && preferredRaw !== "" && preferredAddress === undefined) {
    log(
      `MIROLI_PANEL_ADDRESS "${preferredRaw}" is not a usable IPv4 address; ignoring it for publication`,
    );
  }
  const publisher = new MdnsPublisher({
    hostname,
    listAddresses: () =>
      localNetworkAddresses(
        (deps.listInterfaces?.() ?? networkInterfaces()) as Parameters<
          typeof localNetworkAddresses
        >[0],
      ).filter((address) => !excluded.has(address)),
    ...(preferredAddress !== undefined ? { preferredAddress } : {}),
    spawnPublish: deps.spawnPublish ?? realSpawnPublish,
    log,
  });
  publisher.tick();
  if (deps.runUntilStopped === false) {
    publisher.stop();
    return 0;
  }
  const setIntervalFn = deps.setIntervalFn ?? setInterval;
  const clearIntervalFn = deps.clearIntervalFn ?? clearInterval;
  // Deliberately NOT unref'd (F5): with no usable interface and no
  // live announcements this interval is the only thing keeping the
  // process alive, so systemd's Restart=on-failure is not needed for
  // the "started before the network" case and the publisher simply
  // keeps retrying on its poll cadence (no fast loop).
  const timer = setIntervalFn(() => publisher.tick(), deps.pollMs ?? 5_000);
  const onSignal =
    deps.onSignal ??
    ((signal, listener) => {
      process.once(signal, listener);
    });
  const shutdown = (): void => {
    clearIntervalFn(timer);
    publisher.stop();
    process.exitCode = 0;
  };
  onSignal("SIGTERM", shutdown);
  onSignal("SIGINT", shutdown);
  return 0;
}

const invokedAsScript = isMainModule(import.meta.url);

if (invokedAsScript) {
  try {
    process.exitCode = main({ env: process.env });
  } catch (error) {
    console.error(error instanceof Error ? error.message : "mDNS publisher failed to start");
    process.exitCode = 1;
  }
}
