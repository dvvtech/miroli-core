/**
 * Minimal mDNS announcement for the configured panel hostname (MC-003J5B).
 *
 * Mechanism: Debian 13 / Avahi 0.8 `avahi-publish-address` (avahi-utils)
 * registers one address record per process until terminated. This
 * supervisor keeps one such process per eligible LAN IPv4 address,
 * respawns them when interfaces/addresses change, and never substitutes
 * a different name on conflict. Failure here must never stop the real
 * backend: it runs as its own optional systemd unit beside it.
 *
 * Multiple addresses under one name: each avahi-publish-address process
 * registers one A record for the hostname; several such processes give
 * the name several A records. This is standard mDNS behaviour and is
 * the documented intent here, but it was NOT verified against a real
 * Avahi 0.8 on the Pi in MC-003J5B/R1 (mock spawns in tests prove only
 * the supervisor logic). If Avahi ever rejected a second record for
 * the same name, that process exits, is retried under the same name,
 * and the name still resolves via the first address.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { networkInterfaces } from "node:os";
import { isMainModule } from "./entrypoint.js";
import { localNetworkAddresses } from "../access/transport.js";
import { parsePanelExcludedAddresses, parsePanelHostname } from "../config.js";

export interface PublishHandle {
  kill(signal?: NodeJS.Signals): boolean;
  onExit(listener: () => void): void;
}

export interface MdnsPublisherDeps {
  hostname: string;
  /** Currently eligible LAN IPv4 addresses (already filtered). */
  listAddresses: () => string[];
  spawnPublish: (hostname: string, address: string) => PublishHandle;
  log?: (message: string) => void;
  retryDelayMs?: number;
}

export function planPublishDiff(
  current: readonly string[],
  desired: readonly string[],
): { start: string[]; stop: string[] } {
  const desiredSet = new Set(desired);
  const currentSet = new Set(current);
  return {
    start: [...desiredSet].filter((address) => !currentSet.has(address)).sort(),
    stop: [...currentSet].filter((address) => !desiredSet.has(address)).sort(),
  };
}

export class MdnsPublisher {
  readonly #deps: MdnsPublisherDeps;
  readonly #handles = new Map<string, PublishHandle>();
  readonly #failedAt = new Map<string, number>();
  #stopped = false;

  constructor(deps: MdnsPublisherDeps) {
    this.#deps = deps;
  }

  get activeAddresses(): string[] {
    return [...this.#handles.keys()].sort();
  }

  tick(now = Date.now()): void {
    if (this.#stopped) return;
    const desired = [...new Set(this.#deps.listAddresses())].sort();
    const { start, stop } = planPublishDiff(
      [...this.#handles.keys()],
      desired.filter((address) => {
        const failedAt = this.#failedAt.get(address);
        const delay = this.#deps.retryDelayMs ?? 5_000;
        // A crashed/conflicting announcement is retried later under the
        // same name — never renamed and never a reason to stop others.
        return failedAt === undefined || now - failedAt >= delay;
      }),
    );
    for (const address of stop) {
      this.#handles.get(address)?.kill("SIGTERM");
      this.#handles.delete(address);
      this.#failedAt.delete(address);
    }
    for (const address of start) {
      try {
        const handle = this.#deps.spawnPublish(this.#deps.hostname, address);
        this.#handles.set(address, handle);
        this.#failedAt.delete(address);
        this.#deps.log?.(`announcing ${this.#deps.hostname} at ${address}`);
        handle.onExit(() => {
          if (this.#handles.get(address) === handle) {
            this.#handles.delete(address);
            if (!this.#stopped) {
              this.#failedAt.set(address, Date.now());
              this.#deps.log?.(
                `announcement for ${address} ended; will retry the same name ${this.#deps.hostname}`,
              );
            }
          }
        });
      } catch (error) {
        this.#failedAt.set(address, now);
        this.#deps.log?.(
          `could not announce ${this.#deps.hostname} at ${address}: ${error instanceof Error ? error.message : "unknown error"}`,
        );
      }
    }
  }

  stop(): void {
    this.#stopped = true;
    for (const handle of this.#handles.values()) handle.kill("SIGTERM");
    this.#handles.clear();
    this.#failedAt.clear();
  }
}

function realSpawnPublish(hostname: string, address: string): PublishHandle {
  const child: ChildProcess = spawn("avahi-publish-address", [hostname, address], {
    stdio: "inherit",
  });
  return {
    kill: (signal) => child.kill(signal),
    onExit: (listener) => {
      child.once("exit", listener);
      child.once("error", listener);
    },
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
 */
export function main(deps: MdnsMainDeps): number {
  const log = deps.log ?? ((message: string) => console.log(message));
  const hostname = parsePanelHostname(deps.env.MIROLI_PANEL_HOSTNAME);
  if (hostname === undefined) {
    log("MIROLI_PANEL_HOSTNAME is not set; nothing to announce");
    return 0;
  }
  const excluded = new Set(parsePanelExcludedAddresses(deps.env.MIROLI_PANEL_EXCLUDED_ADDRESSES));
  const publisher = new MdnsPublisher({
    hostname,
    listAddresses: () =>
      localNetworkAddresses(
        (deps.listInterfaces?.() ?? networkInterfaces()) as Parameters<
          typeof localNetworkAddresses
        >[0],
      ).filter((address) => !excluded.has(address)),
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
