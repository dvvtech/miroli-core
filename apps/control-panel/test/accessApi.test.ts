import { describe, expect, it, vi } from "vitest";
import { AccessApiError, accessErrorMessage, createAccessApi } from "../src/access/accessApi";

function response(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  } as Response;
}

describe("MC-003I3 access API client", () => {
  it("sends mutations with the access action header and exact JSON body", async () => {
    const calls: { url: string; init?: RequestInit | undefined }[] = [];
    const fetchFn = (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return Promise.resolve(response({ device: { id: "d1" } }));
    };
    const api = createAccessApi(fetchFn);
    await api.redeem("012345", "Телефон");
    expect(calls[0]?.url).toBe("/api/v1/access/redeem");
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers["X-Miroli-Action"]).toBe("access");
    expect(headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      pin: "012345",
      name: "Телефон",
    });
  });

  it("maps server error codes and PIN extras, never raw messages", async () => {
    const fetchFn = () =>
      Promise.resolve(response({ code: "invalid-pin", attemptsRemaining: 2 }, 403));
    const api = createAccessApi(fetchFn);
    const error = await api.redeem("000000", "Телефон").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AccessApiError);
    expect((error as AccessApiError).code).toBe("invalid-pin");
    expect((error as AccessApiError).attemptsRemaining).toBe(2);
    expect((error as AccessApiError).uncertain).toBe(false);
    expect(accessErrorMessage("invalid-pin")).not.toContain("invalid-pin");
  });

  it("times out a hanging request and marks mutations uncertain", async () => {
    const hanging = (_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
      });
    const api = createAccessApi(hanging, 20);
    const mutation = await api.revokeDevice("d1").catch((e: unknown) => e);
    expect((mutation as AccessApiError).code).toBe("network");
    expect((mutation as AccessApiError).uncertain).toBe(true);
    const read = await api.getSession().catch((e: unknown) => e);
    expect((read as AccessApiError).uncertain).toBe(false);
  });

  it("keeps the lost-response case distinguishable for redeem", async () => {
    const failing = () => Promise.reject(new Error("socket hang up"));
    const api = createAccessApi(failing);
    const error = await api.redeem("123456", "Телефон").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AccessApiError);
    expect((error as AccessApiError).uncertain).toBe(true);
    expect(vi).toBeDefined();
  });

  it("rejects a truncated 200 body and marks only writes uncertain", async () => {
    const api = createAccessApi(async () => new Response("{", { status: 200 }));
    await expect(api.getSession()).rejects.toMatchObject({ uncertain: false });
    await expect(api.logout()).rejects.toMatchObject({ uncertain: true });
  });
});
