import { describe, expect, it } from "vitest";
import { parseServerConfig } from "../src/config.js";

describe("parseServerConfig", () => {
  it("uses defaults", () => {
    expect(parseServerConfig({} as NodeJS.ProcessEnv)).toEqual({ host: "127.0.0.1", port: 3000 });
  });

  it("accepts overrides including port 0", () => {
    expect(parseServerConfig({ HOST: "0.0.0.0", PORT: "0" } as NodeJS.ProcessEnv)).toEqual({
      host: "0.0.0.0",
      port: 0,
    });
    expect(parseServerConfig({ PORT: "8080" } as NodeJS.ProcessEnv).port).toBe(8080);
  });

  it.each(["abc", "-1", "65536", "3.14", "", "12x"])("rejects PORT=%s", (port) => {
    expect(() => parseServerConfig({ PORT: port } as NodeJS.ProcessEnv)).toThrow(/PORT/);
  });

  it.each(["", "  ", "my host"])("rejects HOST=%j", (host) => {
    expect(() => parseServerConfig({ HOST: host } as NodeJS.ProcessEnv)).toThrow(/HOST/);
  });
});
