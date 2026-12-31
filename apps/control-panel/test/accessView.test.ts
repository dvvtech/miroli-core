import { describe, expect, it } from "vitest";
import {
  canRenameDevice,
  canRevokeDevice,
  formatCountdown,
  formatDateTimeRu,
  remainingMs,
  roleLabel,
  sanitizePinInput,
  suggestDeviceName,
  validateDeviceName,
} from "../src/access/accessView";

describe("MC-003I3 access view helpers", () => {
  it("preserves leading zeros and strips non-digits from the PIN input", () => {
    expect(sanitizePinInput("012345")).toBe("012345");
    expect(sanitizePinInput(" 0a1-2b3456 ")).toBe("012345");
    expect(sanitizePinInput("123456789")).toBe("123456");
    expect(sanitizePinInput("")).toBe("");
  });

  it("mirrors the server name validator (trim, 64 code points, no controls)", () => {
    expect(validateDeviceName("  Телефон  ")).toEqual({ ok: true, value: "Телефон" });
    expect(validateDeviceName("")).toEqual({ ok: false });
    expect(validateDeviceName("   ")).toEqual({ ok: false });
    expect(validateDeviceName("а".repeat(64)).ok).toBe(true);
    expect(validateDeviceName("а".repeat(65))).toEqual({ ok: false });
    const withControl = `bad${String.fromCharCode(0)}name`;
    const withDel = `bad${String.fromCharCode(0x7f)}name`;
    expect(validateDeviceName(withControl)).toEqual({ ok: false });
    expect(validateDeviceName(withDel)).toEqual({ ok: false });
  });

  it("suggests a coarse editable name without fingerprinting", () => {
    expect(suggestDeviceName({ userAgent: "Mozilla/5.0 (Linux; Android 14) Mobile" })).toContain(
      "Android",
    );
    expect(suggestDeviceName({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS)" })).toContain(
      "iPhone",
    );
    expect(suggestDeviceName({ platform: "Win32" })).toContain("Windows");
    expect(suggestDeviceName({ userAgentDataPlatform: "macOS" })).toContain("Mac");
    expect(suggestDeviceName({})).toBe("Моё устройство");
  });

  it("formats Russian dates and countdowns", () => {
    const formatted = formatDateTimeRu("2026-01-15T10:30:00.000Z");
    expect(formatted).toContain("2026");
    expect(formatDateTimeRu("not-a-date")).toBe("—");
    expect(formatCountdown(45_000)).toBe("45 с");
    expect(formatCountdown(125_000)).toBe("2 мин 05 с");
    expect(formatCountdown(0)).toBe("истёк");
    expect(remainingMs("2026-01-15T10:31:00.000Z", Date.parse("2026-01-15T10:30:00.000Z"))).toBe(
      60_000,
    );
    expect(remainingMs("bad", 0)).toBe(0);
  });

  it("labels roles and gates rename/revoke by actor and identity", () => {
    expect(roleLabel("owner")).toBe("Владелец");
    expect(roleLabel("panel")).toBe("Панель управления");
    expect(roleLabel("display")).toBe("Дополнительный экран");
    expect(canRenameDevice("owner", false)).toBe(true);
    expect(canRenameDevice("panel", true)).toBe(true);
    expect(canRenameDevice("panel", false)).toBe(false);
    expect(canRenameDevice("display", true)).toBe(false);
    expect(canRevokeDevice("owner", "panel", false)).toBe(true);
    expect(canRevokeDevice("owner", "owner", false)).toBe(false);
    expect(canRevokeDevice("owner", "panel", true)).toBe(false);
    expect(canRevokeDevice("panel", "display", false)).toBe(false);
  });
});
