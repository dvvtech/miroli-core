import { join, resolve } from "node:path";
import { ACCESS_FILE_NAME, AccessService, AccessStorage } from "../src/access/index.js";

/**
 * Test fixture (MC-003I2): prepares a real access store in the test data
 * directory and enrols its first owner through the same internal paths
 * the local screen uses (prepare -> internal PIN read -> redeem), then
 * returns the resulting session secret for use as the browser cookie.
 * No protection bypass: scenarios run with protection enabled and real
 * sessions, exactly like production clients.
 */
const secretsByDir = new Map<string, string>();

export async function prepareOwnerAccess(dataDir: string): Promise<string> {
  const key = resolve(dataDir);
  const cached = secretsByDir.get(key);
  if (cached !== undefined) return cached;
  const storage = new AccessStorage(join(key, "access", ACCESS_FILE_NAME));
  const prepared = await storage.prepareNew();
  if (prepared.status !== "saved" && prepared.status !== "already-exists") {
    throw new Error(`access fixture preparation failed: ${prepared.status}`);
  }
  const service = new AccessService({ storage });
  try {
    await service.open();
    const status = service.getStatus();
    if (status.state === "ready") {
      throw new Error("access fixture: store already has an owner but no cached secret");
    }
    await service.issueSetupPinForLocalDisplay();
    const pinResult = await service.readActivePinForLocalDisplay();
    if (!pinResult.ok || pinResult.value === undefined) {
      throw new Error("access fixture: no setup PIN issued");
    }
    const redeemed = await service.redeemInvite(pinResult.value.pin, "Владелец (тест)");
    if (!redeemed.ok) throw new Error(`access fixture redeem failed: ${redeemed.error.code}`);
    secretsByDir.set(key, redeemed.value.sessionSecret);
    return redeemed.value.sessionSecret;
  } finally {
    service.destroy();
  }
}

export function sessionCookieHeader(secret: string): string {
  return `miroli_session=${secret}`;
}

export function ownerExtraHeaders(secret: string | undefined): Record<string, string> | undefined {
  return secret === undefined ? undefined : { Cookie: sessionCookieHeader(secret) };
}
