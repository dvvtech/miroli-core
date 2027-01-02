import type { AccessRole } from "@miroli/shared";

/**
 * Pure presentation helpers for the access UI (MC-003I3): no DOM, no
 * fetch, so every rule here is unit-tested directly. Device names are
 * untrusted display data and are always rendered as text.
 */

export type PanelLocale = "ru" | "en";

export function roleLabel(role: AccessRole, locale: PanelLocale = "ru"): string {
  if (locale === "en") {
    switch (role) {
      case "owner":
        return "Owner";
      case "panel":
        return "Control panel";
      case "display":
        return "Additional screen";
    }
  }
  switch (role) {
    case "owner":
      return "Владелец";
    case "panel":
      return "Панель управления";
    case "display":
      return "Дополнительный экран";
  }
}

/** Mirrors the server validator: trimmed, 1..64 code points, no controls. */
export function validateDeviceName(value: string): { ok: true; value: string } | { ok: false } {
  const trimmed = value.trim();
  if (trimmed === "") return { ok: false };
  if ([...trimmed].length > 64) return { ok: false };
  for (const char of trimmed) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return { ok: false };
  }
  return { ok: true, value: trimmed };
}

/** PIN input: digits only, at most six, leading zeros preserved. */
export function sanitizePinInput(value: string): string {
  return value.replace(/\D/g, "").slice(0, 6);
}

export function formatDateTimeRu(iso: string, locale: PanelLocale = "ru"): string {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return "—";
  return new Intl.DateTimeFormat(locale === "en" ? "en-GB" : "ru-RU", {
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(time));
}

export function remainingMs(expiresAtIso: string, nowMs: number): number {
  const time = Date.parse(expiresAtIso);
  if (!Number.isFinite(time)) return 0;
  return Math.max(0, time - nowMs);
}

/** "2 мин 05 с" / "45 с" / "истёк" for non-positive remainders. */
export function formatCountdown(ms: number, locale: PanelLocale = "ru"): string {
  if (ms <= 0) return locale === "en" ? "expired" : "истёк";
  const totalSeconds = Math.ceil(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (locale === "en") {
    if (minutes === 0) return `${seconds} s`;
    return `${minutes} min ${String(seconds).padStart(2, "0")} s`;
  }
  if (minutes === 0) return `${seconds} с`;
  return `${minutes} мин ${String(seconds).padStart(2, "0")} с`;
}

export interface SuggestedNameInput {
  userAgent?: string | undefined;
  platform?: string | undefined;
  userAgentDataPlatform?: string | undefined;
}

/**
 * A simple editable default from coarse browser/platform hints only.
 * No fingerprinting: only the platform family influences the label.
 */
export function suggestDeviceName(input: SuggestedNameInput): string {
  const hint = `${input.userAgentDataPlatform ?? ""} ${input.platform ?? ""}`.toLowerCase();
  const ua = (input.userAgent ?? "").toLowerCase();
  const both = `${hint} ${ua}`;
  const isPhone = /android|iphone|mobile/.test(both);
  if (/ipad/.test(both) || /tablet/.test(both)) return "Планшет";
  if (/android/.test(both)) return isPhone ? "Телефон Android" : "Устройство Android";
  if (/iphone/.test(both)) return "Телефон iPhone";
  if (/win/.test(both)) return "Компьютер Windows";
  if (/mac/.test(both)) return "Компьютер Mac";
  if (/linux/.test(both)) return "Компьютер Linux";
  return "Моё устройство";
}

export function browserSuggestedName(): string {
  const nav = typeof navigator === "undefined" ? undefined : navigator;
  const userAgentData = nav as (Navigator & { userAgentData?: { platform?: string } }) | undefined;
  return suggestDeviceName({
    userAgent: nav?.userAgent,
    platform: nav?.platform,
    userAgentDataPlatform: userAgentData?.userAgentData?.platform,
  });
}

export function canRenameDevice(actorRole: AccessRole, isCurrent: boolean): boolean {
  return actorRole === "owner" || (actorRole === "panel" && isCurrent);
}

export function canRevokeDevice(
  actorRole: AccessRole,
  targetRole: AccessRole,
  isCurrent: boolean,
): boolean {
  return actorRole === "owner" && !isCurrent && targetRole !== "owner";
}
