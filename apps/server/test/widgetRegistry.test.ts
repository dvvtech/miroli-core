/**
 * MC-003C acceptance tests for the built-in widget registry generator.
 *
 * Everything runs in temporary directories with isolated output paths: the
 * real `widgets/` catalog and the real generated modules are never modified
 * by these tests (the generator CLI is invoked with explicit paths).
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import type { BuiltinWidgetRegistry } from "@miroli/shared";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const GENERATOR_JS = path.join(REPO_ROOT, "tools/widgets/dist/tools/widgets/generate.js");
const VITE_ENTRY = path.join(REPO_ROOT, "node_modules/vite/dist/node/index.js");

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runNode(args: string[], cwd: string = REPO_ROOT): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(process.execPath, args, { cwd }, (error, stdout, stderr) => {
      const code = error === null ? 0 : ((error as { code?: unknown }).code ?? 1);
      resolve({
        code: typeof code === "number" ? code : 1,
        stdout: String(stdout),
        stderr: String(stderr),
      });
    });
  });
}

beforeAll(async () => {
  if (!existsSync(GENERATOR_JS)) {
    const tscBin = path.join(REPO_ROOT, "node_modules/typescript/bin/tsc");
    const built = await runNode([tscBin, "-p", "tools/widgets/tsconfig.json"]);
    expect(built.code, built.stderr).toBe(0);
  }
}, 180_000);

const tempRoots: string[] = [];

afterEach(async () => {
  for (const root of tempRoots.splice(0)) {
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

interface Fixture {
  root: string;
  widgetsDir: string;
  sharedOut: string;
  displayOut: string;
}

async function makeFixture(): Promise<Fixture> {
  // Under the repository root so Vitest/Vite can serve the generated
  // modules in tests; each fixture is a unique, cleaned-up directory.
  const root = await mkdtemp(path.join(REPO_ROOT, ".widget-test-"));
  tempRoots.push(root);
  return {
    root,
    widgetsDir: path.join(root, "widgets"),
    sharedOut: path.join(root, "out/shared/generated/registry.ts"),
    displayOut: path.join(root, "out/display/generated/widgetLoaders.ts"),
  };
}

async function generate(fixture: Fixture): Promise<RunResult> {
  return runNode([
    GENERATOR_JS,
    "--repo-root",
    REPO_ROOT,
    "--widgets-dir",
    fixture.widgetsDir,
    "--shared-out",
    fixture.sharedOut,
    "--display-out",
    fixture.displayOut,
  ]);
}

interface WidgetFiles {
  folder: string;
  manifest?: string;
  manifestObject?: Record<string, unknown>;
  index?: string;
  settings?: string;
  style?: string;
  omitManifest?: boolean;
  omitIndex?: boolean;
}

const MINIMAL_INDEX = `import type { WidgetDefinition } from "@miroli/display/contracts";
const definition: WidgetDefinition = {
  mount() {},
};
export default definition;
`;

async function writeWidget(fixture: Fixture, files: WidgetFiles): Promise<string> {
  const dir = path.join(fixture.widgetsDir, files.folder);
  await mkdir(dir, { recursive: true });
  if (!files.omitManifest) {
    const text =
      files.manifest ??
      JSON.stringify(files.manifestObject ?? { id: `miroli.${files.folder}`, name: files.folder });
    await writeFile(path.join(dir, "manifest.json"), text, "utf8");
  }
  if (!files.omitIndex) {
    await writeFile(path.join(dir, "index.ts"), files.index ?? MINIMAL_INDEX, "utf8");
  }
  if (files.settings !== undefined) {
    await writeFile(path.join(dir, "settings.ts"), files.settings, "utf8");
  }
  if (files.style !== undefined) {
    await writeFile(path.join(dir, "style.css"), files.style, "utf8");
  }
  return dir;
}

let registryImportCounter = 0;

async function importRegistry(sharedOut: string): Promise<BuiltinWidgetRegistry> {
  // Import a uniquely named copy in the same directory (its relative factory
  // import still resolves) so re-imports after re-generation are not served
  // from a stale module cache.
  registryImportCounter += 1;
  const copyPath = sharedOut.replace(/\.ts$/, `-test-${registryImportCounter}.ts`);
  await writeFile(copyPath, await readFile(sharedOut, "utf8"), "utf8");
  const mod = (await import(pathToFileURL(copyPath).href)) as {
    builtinWidgetRegistry: BuiltinWidgetRegistry;
  };
  return mod.builtinWidgetRegistry;
}

describe("widget registry generation (MC-003C)", () => {
  it("produces an empty registry when the catalog is missing and when it is empty", async () => {
    const missing = await makeFixture();
    const missingRun = await generate(missing);
    expect(missingRun.code, missingRun.stderr).toBe(0);
    expect((await importRegistry(missing.sharedOut)).list()).toEqual([]);
    const displayText = await readFile(missing.displayOut, "utf8");
    expect(displayText).toContain("builtinWidgetLoaders");
    expect(displayText).not.toContain("miroli.");

    const empty = await makeFixture();
    await mkdir(empty.widgetsDir, { recursive: true });
    await writeFile(path.join(empty.widgetsDir, "README.md"), "# not a widget\n", "utf8");
    const emptyRun = await generate(empty);
    expect(emptyRun.code, emptyRun.stderr).toBe(0);
    expect((await importRegistry(empty.sharedOut)).list()).toEqual([]);
  }, 120_000);

  it("registers two widgets with defaults, field order, __proto__ preservation and stable output", async () => {
    const fixture = await makeFixture();
    await writeWidget(fixture, {
      folder: "alpha-dir",
      manifestObject: { id: "zeta.one", name: "One" },
    });
    await writeWidget(fixture, {
      folder: "beta",
      manifestObject: {
        id: "alpha.two",
        name: "Two",
        layout: { defaultWidth: 400 },
      },
      index: `import type { WidgetDefinition } from "@miroli/display/contracts";
import type { InferSettings } from "@miroli/shared";
import type widgetSettings from "./settings.js";
(globalThis as Record<string, unknown>).__miroliMetaMarker = true;
const definition: WidgetDefinition<InferSettings<typeof widgetSettings>> = {
  mount() {},
};
export default definition;
`,
      settings: `import { defineSettings } from "@miroli/shared";
const schema = defineSettings({
  mode: {
    type: "select",
    label: "Mode",
    default: "day",
    options: [
      { value: "day", label: "Day" },
      { value: "night", label: "Night" },
    ],
  },
  seconds: { type: "boolean", label: "Seconds", default: true },
});
Object.defineProperty(schema, "__proto__", {
  value: { type: "string", label: "Proto", default: "x" },
  enumerable: true,
  writable: true,
  configurable: true,
});
export default schema;
`,
      style: ".two { color: red; }\n",
    });

    const run = await generate(fixture);
    expect(run.code, run.stderr).toBe(0);

    const registry = await importRegistry(fixture.sharedOut);
    // Importing metadata must not execute any client widget module.
    expect((globalThis as Record<string, unknown>).__miroliMetaMarker).toBeUndefined();

    const records = registry.list();
    expect(records.map((r) => r.manifest.id)).toEqual(["alpha.two", "zeta.one"]);
    const two = registry.get("alpha.two");
    expect(two).toBeDefined();
    expect(two?.manifest.layout.defaultWidth).toBe(400);
    expect(two?.manifest.layout.defaultHeight).toBe(200);
    expect(two?.manifest.settingsVersion).toBe(1);
    expect(Object.keys(two?.settings ?? {})).toEqual(["mode", "seconds", "__proto__"]);
    expect(Object.hasOwn(two?.settings ?? {}, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(two?.settings ?? {})).toBe(Object.prototype);
    const protoField = (two?.settings ?? {})["__proto__"] as { default?: unknown } | undefined;
    expect(protoField?.default).toBe("x");
    const minimal = registry.get("zeta.one");
    expect(minimal?.settings).toEqual({});
    expect(registry.get("toString")).toBeUndefined();
    expect(registry.get("miroli.missing")).toBeUndefined();

    const displayText = await readFile(fixture.displayOut, "utf8");
    expect(displayText).toContain("/widgets/beta/index.js");
    expect(displayText).toContain("/widgets/beta/style.css?inline");
    expect(displayText).toContain('"alpha.two"');
    // Rejected loads must be evicted from the cache, not replayed forever.
    expect(displayText).toContain("cache.delete(id)");

    // The shared record structure cannot be mutated for other consumers.
    const mutable = registry.get("alpha.two") as unknown as { manifest: { name: string } };
    try {
      mutable.manifest.name = "Changed";
    } catch {
      // Frozen objects throw in strict mode; either way the value must survive.
    }
    expect(registry.get("alpha.two")?.manifest.name).toBe("Two");

    // Re-generation is byte-identical, and removing a type removes it everywhere.
    const sharedBefore = await readFile(fixture.sharedOut, "utf8");
    const displayBefore = await readFile(fixture.displayOut, "utf8");
    const rerun = await generate(fixture);
    expect(rerun.code, rerun.stderr).toBe(0);
    expect(await readFile(fixture.sharedOut, "utf8")).toBe(sharedBefore);
    expect(await readFile(fixture.displayOut, "utf8")).toBe(displayBefore);

    await rm(path.join(fixture.widgetsDir, "beta"), { recursive: true, force: true });
    const afterRemoval = await generate(fixture);
    expect(afterRemoval.code, afterRemoval.stderr).toBe(0);
    const registryAfter = await importRegistry(fixture.sharedOut);
    expect(registryAfter.get("alpha.two")).toBeUndefined();
    expect(registryAfter.list().map((r) => r.manifest.id)).toEqual(["zeta.one"]);
    expect(await readFile(fixture.displayOut, "utf8")).not.toContain("alpha.two");
  }, 120_000);

  it.each([
    {
      name: "missing manifest.json",
      setup: async (f: Fixture) => writeWidget(f, { folder: "case-a", omitManifest: true }),
      expectInStderr: ["case-a/manifest.json", "missing_file"],
    },
    {
      name: "missing index.ts",
      setup: async (f: Fixture) => writeWidget(f, { folder: "case-a", omitIndex: true }),
      expectInStderr: ["case-a/index.ts", "missing_file"],
    },
    {
      name: "wrong-case Manifest.json",
      setup: async (f: Fixture) => {
        const dir = await writeWidget(f, { folder: "case-a", omitManifest: true });
        await writeFile(
          path.join(dir, "Manifest.json"),
          JSON.stringify({ id: "miroli.a", name: "A" }),
          "utf8",
        );
      },
      expectInStderr: ["case-a/manifest.json"],
    },
    {
      name: "damaged JSON",
      setup: async (f: Fixture) => writeWidget(f, { folder: "case-a", manifest: "{not json" }),
      expectInStderr: ["case-a/manifest.json", "invalid_json"],
    },
    {
      name: "invalid layout sizes",
      setup: async (f: Fixture) =>
        writeWidget(f, {
          folder: "case-a",
          manifestObject: { id: "miroli.a", name: "A", layout: { defaultWidth: 10, minWidth: 50 } },
        }),
      expectInStderr: ["case-a/manifest.json", "invalid_value", "layout.defaultWidth"],
    },
    {
      name: "duplicate ids name both catalogs",
      setup: async (f: Fixture) => {
        await writeWidget(f, {
          folder: "first",
          manifestObject: { id: "miroli.dup", name: "One" },
        });
        await writeWidget(f, {
          folder: "second",
          manifestObject: { id: "miroli.dup", name: "Two" },
        });
      },
      expectInStderr: ["duplicate_id", "first", "second"],
    },
    {
      name: "invalid settings default",
      setup: async (f: Fixture) =>
        writeWidget(f, {
          folder: "case-a",
          settings: `import { defineSettings } from "@miroli/shared";
export default defineSettings({
  level: { type: "range", label: "Level", default: 99, min: 0, max: 10 },
});
`,
        }),
      expectInStderr: ["case-a/settings.ts", "invalid_value", "level.default"],
    },
    {
      name: "cyclic visibleWhen",
      setup: async (f: Fixture) =>
        writeWidget(f, {
          folder: "case-a",
          settings: `export default {
  a: { type: "boolean", label: "A", default: true, visibleWhen: { field: "b", equals: true } },
  b: { type: "boolean", label: "B", default: true, visibleWhen: { field: "a", equals: true } },
};
`,
        }),
      expectInStderr: ["case-a/settings.ts", "invalid_value", "visibleWhen"],
    },
    {
      name: "settings without default export",
      setup: async (f: Fixture) =>
        writeWidget(f, { folder: "case-a", settings: "export const schema = {};\n" }),
      expectInStderr: ["case-a/settings.ts", "missing_default_export"],
    },
    {
      name: "index without default export",
      setup: async (f: Fixture) =>
        writeWidget(f, { folder: "case-a", index: "export const definition = { mount() {} };\n" }),
      expectInStderr: ["case-a/index.ts", "TS1192"],
    },
    {
      name: "index export without mount",
      setup: async (f: Fixture) =>
        writeWidget(f, {
          folder: "case-a",
          index: "export default { resize() {} };\n",
        }),
      expectInStderr: ["case-a/index.ts", "TS"],
    },
  ])(
    "rejects $name and publishes nothing",
    async ({ setup, expectInStderr }) => {
      const fixture = await makeFixture();
      await setup(fixture);
      const run = await generate(fixture);
      expect(run.code).not.toBe(0);
      for (const fragment of expectInStderr) {
        expect(run.stderr).toContain(fragment);
      }
      expect(existsSync(fixture.sharedOut)).toBe(false);
      expect(existsSync(fixture.displayOut)).toBe(false);
    },
    120_000,
  );

  it("type-checks the generated Display loader with settings and distinct IDs that shared an identifier", async () => {
    const f = await makeFixture();
    await writeWidget(f, {
      folder: "typed",
      manifestObject: { id: "miroli.a-b", name: "Typed" },
      settings: `import {defineSettings} from "@miroli/shared";
export default defineSettings({caption:{type:"string",label:"Caption",default:"OK"}});`,
      index: `import type {WidgetDefinition} from "@miroli/display/contracts";
import type {InferSettings} from "@miroli/shared";
import type settings from "./settings.js";
const definition: WidgetDefinition<InferSettings<typeof settings>> = {
  mount({container,settings}) {container.textContent = settings.caption;}
};
export default definition;`,
    });
    await writeWidget(f, { folder: "other", manifestObject: { id: "miroli-a.b", name: "Other" } });
    const result = await generate(f);
    expect(result.code, result.stderr).toBe(0);
    const config = path.join(f.root, "tsconfig.json");
    await writeFile(
      config,
      JSON.stringify({
        extends: path.join(REPO_ROOT, "apps/display/tsconfig.json"),
        include: [f.displayOut],
      }),
    );
    const check = await runNode([
      path.join(REPO_ROOT, "node_modules/typescript/bin/tsc"),
      "-p",
      config,
      "--noEmit",
    ]);
    expect(check.code, check.stdout + check.stderr).toBe(0);
  }, 120_000);

  it("keeps literal shared package names intact in labels and values", async () => {
    const f = await makeFixture();
    await writeWidget(f, {
      folder: "text",
      index: "export default {mount(){}};",
      settings: `import {defineSettings} from '@miroli/shared';
export default defineSettings({caption:{type:"string", label:'@miroli/shared',default:"@miroli/shared"}});`,
    });
    const run = await generate(f);
    expect(run.code, run.stderr).toBe(0);
    expect((await importRegistry(f.sharedOut)).get("miroli.text")?.settings.caption).toEqual({
      type: "string",
      label: "@miroli/shared",
      default: "@miroli/shared",
    });
  }, 120_000);

  it("rejects a catalog root link without following it", async (ctx) => {
    const f = await makeFixture();
    const target = path.join(f.root, "target");
    await mkdir(target);
    try {
      await symlink(target, f.widgetsDir, process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      if (
        ["EPERM", "EACCES", "ENOSYS", "EOPNOTSUPP"].includes(
          (error as NodeJS.ErrnoException).code ?? "",
        )
      ) {
        ctx.skip();
        return;
      }
      throw error;
    }
    const run = await generate(f);
    expect(run.code).not.toBe(0);
    expect(run.stderr).toContain("symlink_not_allowed");
    expect(existsSync(f.displayOut)).toBe(false);
  }, 120_000);

  it("does not execute the widget entry through a transitive settings import", async () => {
    const f = await makeFixture();
    const dir = await writeWidget(f, {
      folder: "client",
      index: 'console.log("unexpected-client-execution"); export default {mount(){}};',
      settings: 'import "./helper.js"; export default {};',
    });
    await writeFile(path.join(dir, "helper.ts"), 'import "./index.js";');
    const run = await generate(f);
    expect(run.stdout).not.toContain("unexpected-client-execution");
    expect(run.code).not.toBe(0);
    expect(run.stderr).toContain("client_dependency");
  }, 120_000);

  it("does not keep a stale registry after a previously successful generation fails", async () => {
    const fixture = await makeFixture();
    await writeWidget(fixture, { folder: "case-a" });
    const ok = await generate(fixture);
    expect(ok.code, ok.stderr).toBe(0);
    expect(existsSync(fixture.sharedOut)).toBe(true);

    await writeFile(path.join(fixture.widgetsDir, "case-a/manifest.json"), "{broken", "utf8");
    const failed = await generate(fixture);
    expect(failed.code).not.toBe(0);
    expect(existsSync(fixture.sharedOut)).toBe(false);
    expect(existsSync(fixture.displayOut)).toBe(false);
  }, 120_000);

  it("lazy-loads widget modules and CSS only on loader call in a real Vite build", async () => {
    const fixture = await makeFixture();
    const markerIndex = (
      marker: string,
    ) => `import type { WidgetDefinition } from "@miroli/display/contracts";
(globalThis as Record<string, unknown>).${marker} = true;
const definition: WidgetDefinition = {
  mount() {},
};
export default definition;
`;
    await writeWidget(fixture, {
      folder: "one",
      manifestObject: { id: "miroli.one", name: "One" },
      index: markerIndex("__miroliMarkOne"),
    });
    await writeWidget(fixture, {
      folder: "two",
      manifestObject: { id: "miroli.two", name: "Two" },
      index: markerIndex("__miroliMarkTwo"),
      style: ".two { color: blue; }\n",
    });
    const appDir = path.join(fixture.root, "app");
    await mkdir(appDir, { recursive: true });
    // Generation targets the app layout, as in the real repository.
    fixture.sharedOut = path.join(fixture.root, "shared/registry.ts");
    fixture.displayOut = path.join(appDir, "widgetLoaders.ts");
    const run = await generate(fixture);
    expect(run.code, run.stderr).toBe(0);

    await writeFile(
      path.join(appDir, "main.ts"),
      `import { getBuiltinWidgetLoader } from "./widgetLoaders.js";
async function load(id: "miroli.one" | "miroli.two") {
  const loader = getBuiltinWidgetLoader(id);
  if (loader === undefined) throw new Error("missing loader");
  const loaded = await loader();
  return { css: loaded.css, definition: loaded.definition, mountType: typeof loaded.definition.mount };
}
const g = globalThis as Record<string, unknown>;
const result: Record<string, unknown> = {};
g.__miroliDone = (async () => {
  result.before = { one: g.__miroliMarkOne === true, two: g.__miroliMarkTwo === true };
  const two = await load("miroli.two");
  result.afterTwo = { one: g.__miroliMarkOne === true, two: g.__miroliMarkTwo === true };
  result.twoCss = two.css;
  result.twoMountType = two.mountType;
  const twoAgain = await load("miroli.two");
  result.sameDefinition = twoAgain.definition === two.definition;
  const one = await load("miroli.one");
  result.afterOne = { one: g.__miroliMarkOne === true, two: g.__miroliMarkTwo === true };
  result.oneCss = one.css;
  g.__miroliResult = result;
})();
`,
      "utf8",
    );

    const vite = (await import(pathToFileURL(VITE_ENTRY).href)) as {
      build: (config: unknown) => Promise<unknown>;
    };
    const outDir = path.join(fixture.root, "dist");
    await vite.build({
      root: fixture.root,
      configFile: false,
      logLevel: "silent",
      build: {
        outDir,
        emptyOutDir: true,
        rollupOptions: {
          input: path.join(appDir, "main.ts"),
          output: { entryFileNames: "[name].js", chunkFileNames: "[name]-[hash].js" },
        },
      },
    });

    const runnerPath = path.join(fixture.root, "runner.mjs");
    await writeFile(
      runnerPath,
      `const built = process.argv[2];
await import(built);
await globalThis.__miroliDone;
console.log(JSON.stringify(globalThis.__miroliResult));
`,
      "utf8",
    );
    const findBuiltEntry = async (dir: string): Promise<string> => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          const nested = await findBuiltEntry(full).catch(() => "");
          if (nested !== "") return nested;
        } else if (entry.isFile() && entry.name === "main.js") {
          return full;
        }
      }
      return "";
    };
    const builtEntry = await findBuiltEntry(outDir);
    expect(builtEntry, "Vite build produced a main.js entry").not.toBe("");
    const executed = await runNode([runnerPath, pathToFileURL(builtEntry).href]);
    expect(executed.code, executed.stderr).toBe(0);
    const result = JSON.parse(executed.stdout.trim()) as Record<string, unknown>;
    expect(result.before).toEqual({ one: false, two: false });
    expect(result.afterTwo).toEqual({ one: false, two: true });
    expect(result.twoCss).toMatch(/\.two\{[^}]*color:\s*(?:blue|#00f)/);
    expect(result.twoMountType).toBe("function");
    expect(result.sameDefinition).toBe(true);
    expect(result.afterOne).toEqual({ one: true, two: true });
    expect(result.oneCss).toBeUndefined();
    // CSS was returned as a string in Node (no document exists there), so
    // nothing was inserted into a global document.
  }, 180_000);
});
