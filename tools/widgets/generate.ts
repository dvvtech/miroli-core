/**
 * Built-in widget registry generator (MC-003C, D7).
 *
 * Scans the root `widgets/` catalog, validates every widget type with the
 * existing MC-003A/B parsers, type-checks each client module against the
 * Display contract — and only then publishes two generated modules:
 *
 * - shared metadata for server, control panel and Display
 *   (`packages/shared/src/widgets/generated/registry.ts`), and
 * - lazy Display loaders with optional CSS text
 *   (`apps/display/src/generated/widgetLoaders.ts`).
 *
 * This tool runs on the build host before any consumer. It compiles and
 * loads trusted `settings.ts` modules (their `@miroli/shared` import is
 * resolved to `sharedShim.ts`, so neither a built `dist` nor the generated
 * registry needs to exist yet), but it never executes a widget `index.ts`.
 * Widget client modules are checked with the TypeScript compiler only.
 *
 * On any failure the command exits non-zero, prints one line per issue as
 * `<relative-path> [<stage>:<code>] [field:] message` and removes the
 * generated targets, so a failed build never continues with a stale or
 * partially published registry. Exception texts, setting values and widget
 * sources are never included in diagnostics.
 */

import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

import {
  parseWidgetManifest,
  type WidgetManifest,
} from "../../packages/shared/src/widgets/manifest.js";
import {
  parseSettingsSchema,
  type SettingsSchema,
} from "../../packages/shared/src/widgets/settings.js";

export interface GenerateWidgetRegistryOptions {
  /** Repository root; defaults to the ancestor containing this tool's sources. */
  repoRoot?: string;
  /** Catalog to scan; defaults to `<repoRoot>/widgets`. */
  widgetsDir?: string;
  /** Shared metadata output; defaults to the generated registry in shared. */
  sharedOut?: string;
  /** Display loaders output; defaults to the generated loaders in Display. */
  displayOut?: string;
}

export interface WidgetGenerationError {
  /** Path relative to the widgets catalog (or "." for the catalog itself). */
  path: string;
  stage: string;
  code: string;
  fieldPath?: string;
  message: string;
}

export type GenerateWidgetRegistryResult =
  { success: true; widgetIds: string[] } | { success: false; errors: WidgetGenerationError[] };

interface DiscoveredWidget {
  dirName: string;
  dirAbs: string;
  indexPath?: string;
  settingsPath?: string;
  stylePath?: string;
  manifest?: WidgetManifest;
  settings: SettingsSchema;
}

const EXPECTED_FILES = ["manifest.json", "index.ts", "settings.ts", "style.css"] as const;

let tempCounter = 0;

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toPosix(value: string): string {
  return value.split(path.sep).join("/");
}

/** Relative import specifier from a directory to a file, POSIX separators. */
function relativeImport(fromDir: string, toFile: string): string {
  let rel = toPosix(path.relative(fromDir, toFile));
  if (!rel.startsWith(".")) rel = `./${rel}`;
  return rel.replace(/\.ts$/, ".js");
}

function isInsideDir(file: string, dir: string): boolean {
  const rel = path.relative(dir, file);
  return rel !== "" && !rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel);
}

function diagnosticMessage(code: number): string {
  switch (code) {
    case 1192:
      return "Module has no default export";
    case 2305:
      return "Module has no exported member";
    case 2307:
    case 2792:
      return "Unresolved import";
    case 2322:
    case 2345:
    case 2739:
    case 2741:
      return "Export is incompatible with the Display WidgetDefinition contract";
    default:
      return "TypeScript diagnostic";
  }
}

/** Finds the repository root by looking for this tool's marker files. */
export async function findRepoRoot(startDir: string): Promise<string> {
  let current = path.resolve(startDir);
  for (;;) {
    if (
      existsSync(path.join(current, "tools/widgets/sharedShim.ts")) &&
      existsSync(path.join(current, "packages/shared/src/widgets/settings.ts"))
    ) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) throw new Error("Repository root not found");
    current = parent;
  }
}

class Generator {
  readonly repoRoot: string;
  readonly widgetsDir: string;
  readonly sharedOut: string;
  readonly displayOut: string;
  readonly errors: WidgetGenerationError[] = [];
  readonly widgets: DiscoveredWidget[] = [];

  constructor(options: Required<GenerateWidgetRegistryOptions>) {
    this.repoRoot = path.resolve(options.repoRoot);
    this.widgetsDir = path.resolve(options.widgetsDir);
    this.sharedOut = path.resolve(options.sharedOut);
    this.displayOut = path.resolve(options.displayOut);
  }

  error(entry: WidgetGenerationError): void {
    this.errors.push(entry);
  }

  /** Relative catalog path for a file inside a widget directory. */
  relToWidgets(absPath: string): string {
    return toPosix(path.relative(this.widgetsDir, absPath));
  }

  async run(): Promise<GenerateWidgetRegistryResult> {
    await this.scan();
    this.checkDuplicateIds();
    for (const widget of this.widgets) {
      if (widget.settingsPath !== undefined) {
        await this.loadSettings(widget);
      }
    }
    if (this.errors.length === 0) {
      await this.typeCheckWidgets();
    }
    if (this.errors.length > 0) {
      await this.removeTargets();
      return { success: false, errors: sortErrors(this.errors) };
    }
    const records = this.widgets
      .filter((w) => w.manifest !== undefined)
      .sort((a, b) => compareCodeUnits(a.manifest?.id ?? "", b.manifest?.id ?? ""));
    try {
      await this.publish(records);
    } catch {
      await this.removeTargets();
      this.error({
        path: ".",
        stage: "publish",
        code: "publish_failed",
        message: "Generated registry could not be published",
      });
      return { success: false, errors: sortErrors(this.errors) };
    }
    return { success: true, widgetIds: records.map((w) => w.manifest?.id ?? "") };
  }

  async removeTargets(): Promise<void> {
    for (const target of [this.sharedOut, this.displayOut]) {
      try {
        await unlink(target);
      } catch {
        // Best effort: the target may not exist or may not be a plain file.
      }
    }
  }

  async scan(): Promise<void> {
    let names: string[];
    try {
      const root = await lstat(this.widgetsDir);
      if (root.isSymbolicLink()) {
        this.error({
          path: ".",
          stage: "scan",
          code: "symlink_not_allowed",
          message: "Widgets catalog must not be a symbolic link",
        });
        return;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return; // Absent catalog on a clean checkout is a valid empty registry.
      }
      this.error({
        path: ".",
        stage: "scan",
        code: "read_failed",
        message: "Widgets catalog cannot be read",
      });
      return;
    }
    try {
      const dirents = await readdir(this.widgetsDir, { withFileTypes: true });
      names = dirents.map((d) => d.name).sort(compareCodeUnits);
      const byName = new Map(dirents.map((d) => [d.name, d]));
      for (const name of names) {
        const dirent = byName.get(name);
        if (dirent === undefined) continue;
        if (dirent.isSymbolicLink()) {
          this.error({
            path: name,
            stage: "scan",
            code: "symlink_not_allowed",
            message: "Symbolic links are not followed",
          });
          continue;
        }
        if (!dirent.isDirectory()) continue; // Plain files (e.g. README) are ignored.
        await this.scanWidget(path.join(this.widgetsDir, name), name);
      }
    } catch {
      this.error({
        path: ".",
        stage: "scan",
        code: "read_failed",
        message: "Widgets catalog cannot be read",
      });
    }
  }

  async expectedFile(
    widget: DiscoveredWidget,
    names: ReadonlySet<string>,
    fileName: string,
    required: boolean,
  ): Promise<string | undefined> {
    const rel = `${widget.dirName}/${fileName}`;
    if (!names.has(fileName)) {
      if (required) {
        this.error({
          path: rel,
          stage: "scan",
          code: "missing_file",
          message: "Required file is missing",
        });
      }
      return undefined;
    }
    const abs = path.join(widget.dirAbs, fileName);
    let stats;
    try {
      stats = await lstat(abs);
    } catch {
      this.error({ path: rel, stage: "scan", code: "read_failed", message: "File cannot be read" });
      return undefined;
    }
    if (stats.isSymbolicLink()) {
      this.error({
        path: rel,
        stage: "scan",
        code: "symlink_not_allowed",
        message: "Symbolic links are not followed",
      });
      return undefined;
    }
    if (!stats.isFile()) {
      this.error({
        path: rel,
        stage: "scan",
        code: "invalid_type",
        message: "Expected a regular file",
      });
      return undefined;
    }
    // CSS is not read by the TS compiler. Verify readability even before Display
    // has a runtime consumer that would cause Vite to load this file.
    if (fileName === "style.css") {
      try {
        await readFile(abs);
      } catch {
        this.error({
          path: rel,
          stage: "scan",
          code: "read_failed",
          message: "File cannot be read",
        });
        return undefined;
      }
    }
    return abs;
  }

  async scanWidget(dirAbs: string, dirName: string): Promise<void> {
    const widget: DiscoveredWidget = { dirName, dirAbs, settings: {} };
    this.widgets.push(widget);
    let names: string[];
    try {
      names = await readdir(dirAbs);
    } catch {
      this.error({
        path: dirName,
        stage: "scan",
        code: "read_failed",
        message: "Widget directory cannot be read",
      });
      return;
    }
    const nameSet = new Set(names);
    // Expected names are case-sensitive on every platform: a `Manifest.json`
    // must not silently count as `manifest.json` on case-insensitive systems.
    for (const name of names.slice().sort(compareCodeUnits)) {
      if ((EXPECTED_FILES as readonly string[]).includes(name)) continue;
      if (EXPECTED_FILES.some((expected) => expected.toLowerCase() === name.toLowerCase())) {
        this.error({
          path: `${dirName}/${name}`,
          stage: "scan",
          code: "invalid_file_name",
          message: "File name does not match the expected case",
        });
      }
    }
    const manifestPath = await this.expectedFile(widget, nameSet, "manifest.json", true);
    const indexPath = await this.expectedFile(widget, nameSet, "index.ts", true);
    if (indexPath !== undefined) widget.indexPath = indexPath;
    const settingsPathFound = await this.expectedFile(widget, nameSet, "settings.ts", false);
    if (settingsPathFound !== undefined) widget.settingsPath = settingsPathFound;
    const stylePath = await this.expectedFile(widget, nameSet, "style.css", false);
    if (stylePath !== undefined) widget.stylePath = stylePath;

    if (manifestPath !== undefined) {
      await this.readManifest(widget, manifestPath);
    }
  }

  async readManifest(widget: DiscoveredWidget, manifestPath: string): Promise<void> {
    const rel = `${widget.dirName}/manifest.json`;
    let text: string;
    try {
      text = await readFile(manifestPath, "utf8");
    } catch {
      this.error({
        path: rel,
        stage: "manifest",
        code: "read_failed",
        message: "Manifest cannot be read",
      });
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      this.error({
        path: rel,
        stage: "manifest",
        code: "invalid_json",
        message: "Manifest is not valid JSON",
      });
      return;
    }
    const result = parseWidgetManifest(parsed);
    if (!result.success) {
      for (const issue of result.issues) {
        this.error({
          path: rel,
          stage: "manifest",
          code: issue.code,
          fieldPath: issue.path,
          message: issue.message,
        });
      }
      return;
    }
    widget.manifest = result.value;
  }

  checkDuplicateIds(): void {
    const byId = new Map<string, DiscoveredWidget[]>();
    for (const widget of this.widgets) {
      if (widget.manifest === undefined) continue;
      const group = byId.get(widget.manifest.id) ?? [];
      group.push(widget);
      byId.set(widget.manifest.id, group);
    }
    for (const id of [...byId.keys()].sort(compareCodeUnits)) {
      const group = byId.get(id) ?? [];
      if (group.length < 2) continue;
      const dirs = group.map((w) => w.dirName).sort(compareCodeUnits);
      this.error({
        path: `${dirs[0]}/manifest.json`,
        stage: "manifest",
        code: "duplicate_id",
        fieldPath: "id",
        message: `Duplicate widget type id; catalogs: ${dirs.join(", ")}`,
      });
    }
  }

  collectTypeScriptDiagnostics(
    diagnostics: readonly ts.Diagnostic[],
    widgetDir: (absFile: string) => string | undefined,
    stage: string,
  ): void {
    const seen = new Set<string>();
    for (const diagnostic of diagnostics) {
      const absFile = diagnostic.file?.fileName;
      if (absFile === undefined) continue;
      const rel = widgetDir(path.resolve(absFile));
      if (rel === undefined) continue;
      const start = diagnostic.start ?? 0;
      const key = `${rel}|${diagnostic.code}|${start}`;
      if (seen.has(key)) continue;
      seen.add(key);
      this.error({
        path: rel,
        stage,
        code: `TS${diagnostic.code}`,
        message: diagnosticMessage(diagnostic.code),
      });
    }
  }

  /**
   * Resolve the emitted bare import through a temporary ESM package. Never
   * rewrite user strings (labels, defaults, option values) in emitted code.
   */
  async linkSharedShim(outDir: string, common: string): Promise<void> {
    const source = path.join(this.repoRoot, "tools/widgets/sharedShim.ts");
    const emitted = path.join(outDir, path.relative(common, source).replace(/\.ts$/, ".js"));
    const pkg = path.join(outDir, "node_modules/@miroli/shared");
    await mkdir(pkg, { recursive: true });
    await writeFile(
      path.join(pkg, "package.json"),
      JSON.stringify({ type: "module", exports: "./index.js" }),
    );
    await writeFile(
      path.join(pkg, "index.js"),
      `export * from ${JSON.stringify(relativeImport(pkg, emitted))};\n`,
    );
  }

  /**
   * Compiles a trusted `settings.ts` to a temporary directory (mapping the
   * root `@miroli/shared` import to the validator shim) and loads the
   * compiled module on the build host. Only the parsed snapshot is kept.
   */
  async loadSettings(widget: DiscoveredWidget): Promise<void> {
    const settingsPath = widget.settingsPath;
    if (settingsPath === undefined) return;
    const rel = `${widget.dirName}/settings.ts`;
    const tempRoot = await mkdtemp(path.join(tmpdir(), "miroli-widget-settings-"));
    try {
      const outDir = path.join(tempRoot, "out");
      const program = ts.createProgram([settingsPath], {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        lib: ["lib.es2022.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
        strict: true,
        noUncheckedIndexedAccess: true,
        exactOptionalPropertyTypes: true,
        forceConsistentCasingInFileNames: true,
        skipLibCheck: true,
        declaration: false,
        sourceMap: false,
        types: [],
        outDir,
        baseUrl: this.repoRoot,
        paths: { "@miroli/shared": ["tools/widgets/sharedShim.ts"] },
      });
      const inWidget = (abs: string): string | undefined =>
        isInsideDir(abs, widget.dirAbs) ? this.relToWidgets(abs) : undefined;
      this.collectTypeScriptDiagnostics(
        [...program.getSyntacticDiagnostics(), ...program.getSemanticDiagnostics()],
        inWidget,
        "settings-typecheck",
      );
      if (
        this.errors.some(
          (e) => e.stage === "settings-typecheck" && e.path.startsWith(`${widget.dirName}/`),
        )
      ) {
        return;
      }
      // A settings module may depend on helpers, never on a client entry.
      // Check the whole TS dependency graph before evaluating the module.
      if (
        this.widgets.some(
          (w) => w.indexPath !== undefined && program.getSourceFile(w.indexPath) !== undefined,
        )
      ) {
        this.error({
          path: rel,
          stage: "settings-load",
          code: "client_dependency",
          message: "Settings must be independent of client entries",
        });
        return;
      }
      const emitResult = program.emit();
      this.collectTypeScriptDiagnostics(emitResult.diagnostics, inWidget, "settings-typecheck");
      if (
        emitResult.emitSkipped ||
        this.errors.some(
          (e) => e.stage === "settings-typecheck" && e.path.startsWith(`${widget.dirName}/`),
        )
      ) {
        if (
          !this.errors.some(
            (e) => e.stage === "settings-typecheck" && e.path.startsWith(`${widget.dirName}/`),
          )
        ) {
          this.error({
            path: rel,
            stage: "settings-load",
            code: "import_failed",
            message: "Settings module could not be loaded",
          });
        }
        return;
      }
      const common = commonSourceDirectory(
        program
          .getSourceFiles()
          .filter((f) => !f.isDeclarationFile && !f.fileName.includes("typescript/lib"))
          .map((f) => path.resolve(f.fileName)),
      );
      const relSource = path.relative(common, settingsPath).replace(/\.(ts|tsx|mts|cts)$/, ".js");
      const emitted = path.join(outDir, relSource);
      if (program.getSourceFile(path.join(this.repoRoot, "tools/widgets/sharedShim.ts"))) {
        await this.linkSharedShim(outDir, common);
      }
      await mkdir(outDir, { recursive: true });
      await writeFile(path.join(outDir, "package.json"), '{"type":"module"}\n', "utf8");
      tempCounter += 1;
      let moduleDefault: unknown;
      try {
        const loaded = (await import(`${pathToFileURL(emitted).href}?miroli=${tempCounter}`)) as {
          default?: unknown;
        };
        moduleDefault = loaded.default;
      } catch {
        this.error({
          path: rel,
          stage: "settings-load",
          code: "import_failed",
          message: "Settings module could not be loaded",
        });
        return;
      }
      if (moduleDefault === undefined) {
        this.error({
          path: rel,
          stage: "settings-load",
          code: "missing_default_export",
          message: "Settings module has no default export",
        });
        return;
      }
      const parsed = parseSettingsSchema(moduleDefault);
      if (!parsed.success) {
        for (const issue of parsed.issues) {
          this.error({
            path: rel,
            stage: "settings-schema",
            code: issue.code,
            fieldPath: issue.path,
            message: issue.message,
          });
        }
        return;
      }
      widget.settings = parsed.value;
    } catch {
      this.error({
        path: rel,
        stage: "settings-load",
        code: "import_failed",
        message: "Settings module could not be loaded",
      });
    } finally {
      await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * Type-checks every widget `index.ts` (plus its settings module) without
   * executing it. A staged shared entry re-exports the real validators and
   * the not-yet-published staged registry, so the check is identical to the
   * one the applications will run after publication — on a clean checkout
   * (no generated files, no built shared package) included.
   */
  async typeCheckWidgets(): Promise<void> {
    const checked = this.widgets.filter((w) => w.indexPath !== undefined);
    if (checked.length === 0) return;
    const stageDir = await mkdtemp(path.join(this.repoRoot, ".widgets-stage-"));
    try {
      const sharedIndexPath = path.join(stageDir, "shared-index.ts");
      const src = (rel: string): string =>
        relativeImport(stageDir, path.join(this.repoRoot, "packages/shared/src", rel));
      await writeFile(
        sharedIndexPath,
        [
          `export * from "${src("configuration.ts")}";`,
          `export * from "${src("widgets/manifest.ts")}";`,
          `export * from "${src("widgets/settings.ts")}";`,
          `export * from "./registry.js";`,
          "",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        path.join(stageDir, "registry.ts"),
        this.buildSharedContent(this.sortedRecords(), stageDir),
        "utf8",
      );
      const contractsAbs = path.join(this.repoRoot, "apps/display/src/runtime/contracts.ts");
      const contractsTarget = toPosix(path.relative(stageDir, contractsAbs));
      const fontsAbs = path.join(this.repoRoot, "apps/display/src/fonts/fonts.ts");
      const fontsTarget = toPosix(path.relative(stageDir, fontsAbs));
      const checkByFile = new Map<string, DiscoveredWidget>();
      const checkContents: Array<[string, string]> = [];
      const roots: string[] = [path.join(this.repoRoot, "tools/widgets/vite-env.d.ts")];
      checked.forEach((widget, index) => {
        if (widget.indexPath !== undefined) roots.push(widget.indexPath);
        const checkPath = path.join(stageDir, `check-${index}.ts`);
        checkByFile.set(path.resolve(checkPath), widget);
        const lines: string[] = [
          `import widgetDefinition from ${JSON.stringify(relativeImport(stageDir, widget.indexPath ?? widget.dirAbs))};`,
        ];
        if (widget.settingsPath !== undefined) {
          lines.push(
            `import widgetSettings from ${JSON.stringify(relativeImport(stageDir, widget.settingsPath))};`,
          );
          lines.push(`import type { WidgetDefinition } from "@miroli/display/contracts";`);
          lines.push(`import type { InferSettings } from "@miroli/shared";`);
          lines.push(
            `export const check${index}: WidgetDefinition<InferSettings<typeof widgetSettings>> = widgetDefinition;`,
          );
        } else {
          lines.push(`import type { WidgetDefinition } from "@miroli/display/contracts";`);
          lines.push(`export const check${index}: WidgetDefinition = widgetDefinition;`);
        }
        // Written synchronously below via the collected contents.
        checkContents.push([checkPath, `${lines.join("\n")}\n`]);
      });
      for (const [checkPath] of checkContents) roots.push(checkPath);
      for (const [checkPath, content] of checkContents) {
        await writeFile(checkPath, content, "utf8");
      }
      // Check the generated loader itself with all widgets present. A valid
      // per-widget contract alone does not ensure the heterogeneous map compiles.
      const stagedLoader = path.join(stageDir, "widgetLoaders.ts");
      await writeFile(
        stagedLoader,
        this.buildDisplayContent(this.sortedRecords(), stageDir),
        "utf8",
      );
      roots.push(stagedLoader);
      const program = ts.createProgram(roots, {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        lib: ["lib.es2022.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
        strict: true,
        noUncheckedIndexedAccess: true,
        exactOptionalPropertyTypes: true,
        forceConsistentCasingInFileNames: true,
        skipLibCheck: true,
        declaration: false,
        sourceMap: false,
        noEmit: true,
        types: [],
        baseUrl: stageDir,
        paths: {
          "@miroli/shared": ["shared-index.ts"],
          "@miroli/display/contracts": [contractsTarget],
          "@miroli/display/runtime/contracts": [contractsTarget],
          "@miroli/display/fonts": [fontsTarget],
        },
      });
      const widgetDirs = this.widgets.map((w) => w);
      this.collectTypeScriptDiagnostics(
        [...program.getSyntacticDiagnostics(), ...program.getSemanticDiagnostics()],
        (abs) => {
          if (abs === stagedLoader) return "widgetLoaders.ts";
          const checkWidget = checkByFile.get(abs);
          if (checkWidget !== undefined) {
            return checkWidget.indexPath !== undefined
              ? this.relToWidgets(checkWidget.indexPath)
              : checkWidget.dirName;
          }
          const owner = widgetDirs.find((w) => isInsideDir(abs, w.dirAbs));
          return owner === undefined ? undefined : this.relToWidgets(abs);
        },
        "typecheck",
      );
    } catch {
      this.error({
        path: ".",
        stage: "typecheck",
        code: "typecheck_failed",
        message: "Widget type checking failed",
      });
    } finally {
      await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  sortedRecords(): DiscoveredWidget[] {
    return this.widgets
      .filter((w) => w.manifest !== undefined)
      .slice()
      .sort((a, b) => compareCodeUnits(a.manifest?.id ?? "", b.manifest?.id ?? ""));
  }

  /**
   * Shared metadata module. Records are embedded as a JSON text inside a
   * JSON string literal and parsed back at module load, so the data —
   * including an own `__proto__` key — is preserved exactly. (Embedding
   * objects as JavaScript literals would apply the special `__proto__`
   * literal semantics instead.)
   */
  buildSharedContent(records: DiscoveredWidget[], importDir: string): string {
    const data = records.map((w) => ({
      manifest: w.manifest as WidgetManifest,
      settings: w.settings,
    }));
    const factoryImport = relativeImport(
      importDir,
      path.join(this.repoRoot, "packages/shared/src/widgets/registry.ts"),
    );
    const factoryTypes = relativeImport(
      importDir,
      path.join(this.repoRoot, "packages/shared/src/widgets/registry.ts"),
    );
    return [
      "// Generated by tools/widgets/generate.ts (MC-003C). Do not edit by hand.",
      `import { createBuiltinWidgetRegistry } from "${factoryImport}";`,
      `import type { BuiltinWidgetRegistry, BuiltinWidgetTypeRecord } from "${factoryTypes}";`,
      "",
      `const BUILTIN_WIDGET_RECORDS_JSON = ${JSON.stringify(JSON.stringify(data))};`,
      "",
      "export const builtinWidgetRegistry: BuiltinWidgetRegistry = createBuiltinWidgetRegistry(",
      "  JSON.parse(BUILTIN_WIDGET_RECORDS_JSON) as BuiltinWidgetTypeRecord[],",
      ");",
      "",
      "export const builtinWidgetTypes: readonly BuiltinWidgetTypeRecord[] = builtinWidgetRegistry.list();",
      "",
      "export function listBuiltinWidgetTypes(): readonly BuiltinWidgetTypeRecord[] {",
      "  return builtinWidgetRegistry.list();",
      "}",
      "",
      "export function getBuiltinWidgetType(id: string): BuiltinWidgetTypeRecord | undefined {",
      "  return builtinWidgetRegistry.get(id);",
      "}",
      "",
    ].join("\n");
  }

  /**
   * Display loaders module. Every `import()` is a statically analyzable
   * literal so Vite lazy-loads each widget only when its loader is called;
   * CSS is loaded as text via `?inline` and never inserted globally.
   * Successful loads are cached; a rejected load is evicted immediately so
   * the next call retries instead of replaying a cached failure.
   */
  buildDisplayContent(
    records: DiscoveredWidget[],
    displayDir = path.dirname(this.displayOut),
  ): string {
    const lines: string[] = [
      "// Generated by tools/widgets/generate.ts (MC-003C). Do not edit by hand.",
      `import type { WidgetDefinition } from "@miroli/display/contracts";`,
      `import type { InferSettings, SettingsSchema } from "@miroli/shared";`,
      "",
      "export interface LoadedBuiltinWidget {",
      "  readonly definition: WidgetDefinition<InferSettings<SettingsSchema>>;",
      "  readonly css: string | undefined;",
      "}",
      "",
      "export type BuiltinWidgetLoader = () => Promise<LoadedBuiltinWidget>;",
      "",
      "const cache = new Map<string, Promise<LoadedBuiltinWidget>>();",
      "",
      "function loadCached(",
      "  id: string,",
      "  loader: () => Promise<LoadedBuiltinWidget>,",
      "): Promise<LoadedBuiltinWidget> {",
      "  const existing = cache.get(id);",
      "  if (existing !== undefined) return existing;",
      "  const pending = loader();",
      "  cache.set(id, pending);",
      "  pending.catch(() => {",
      "    if (cache.get(id) === pending) cache.delete(id);",
      "  });",
      "  return pending;",
      "}",
      "",
    ];
    const entries: string[] = [];
    for (const widget of records) {
      const id = widget.manifest?.id ?? "";
      // The sorted ordinal is unique even for e.g. a.b-c and a-b.c.
      const fnName = `load_${entries.length}`;
      const indexImport = relativeImport(displayDir, widget.indexPath ?? widget.dirAbs);
      entries.push(`  ${JSON.stringify(id)}: ${fnName},`);
      lines.push(`function ${fnName}(): Promise<LoadedBuiltinWidget> {`);
      lines.push(`  return loadCached(${JSON.stringify(id)}, async () => {`);
      lines.push(`    const widgetModule = await import(${JSON.stringify(indexImport)});`);
      if (widget.stylePath !== undefined) {
        const cssImport = `${relativeImport(displayDir, widget.stylePath)}?inline`;
        lines.push(`    const cssModule = await import(${JSON.stringify(cssImport)});`);
        lines.push("    return { definition: widgetModule.default, css: cssModule.default };");
      } else {
        lines.push("    return { definition: widgetModule.default, css: undefined };");
      }
      lines.push("  });");
      lines.push("}");
      lines.push("");
    }
    lines.push(
      "export const builtinWidgetLoaders: Readonly<Record<string, BuiltinWidgetLoader>> = Object.freeze({",
      ...entries,
      "});",
      "",
      "const loadersById = new Map<string, BuiltinWidgetLoader>(Object.entries(builtinWidgetLoaders));",
      "",
      "export function getBuiltinWidgetLoader(id: string): BuiltinWidgetLoader | undefined {",
      "  return loadersById.get(id);",
      "}",
      "",
      "export function listBuiltinWidgetLoaderIds(): readonly string[] {",
      "  return Object.freeze([...loadersById.keys()]);",
      "}",
      "",
    );
    return lines.join("\n");
  }

  async publish(records: DiscoveredWidget[]): Promise<void> {
    const sharedContent = this.buildSharedContent(records, path.dirname(this.sharedOut));
    const displayContent = this.buildDisplayContent(records);
    const targets: Array<[string, string]> = [
      [this.sharedOut, sharedContent],
      [this.displayOut, displayContent],
    ];
    const temps: string[] = [];
    for (const [target, content] of targets) {
      const dir = path.dirname(target);
      await mkdir(dir, { recursive: true });
      tempCounter += 1;
      const temp = path.join(dir, `.${path.basename(target)}.tmp-${process.pid}-${tempCounter}`);
      await writeFile(temp, content, "utf8");
      temps.push(temp);
    }
    for (let i = 0; i < targets.length; i++) {
      await rename(temps[i] as string, targets[i]?.[0] as string);
    }
  }
}

/** Longest common parent directory of the given absolute file paths. */
function commonSourceDirectory(files: string[]): string {
  if (files.length === 0) return "";
  let common = path.dirname(files[0] as string).split(path.sep);
  for (const file of files.slice(1)) {
    const dir = path.dirname(file).split(path.sep);
    let i = 0;
    while (i < common.length && i < dir.length && common[i] === dir[i]) i++;
    common = common.slice(0, i);
  }
  const joined = common.join(path.sep);
  if (joined === "") return path.sep;
  // A bare drive prefix ("C:") is drive-relative; root it explicitly.
  return joined.endsWith(":") ? `${joined}${path.sep}` : joined;
}

function sortErrors(errors: WidgetGenerationError[]): WidgetGenerationError[] {
  return errors.slice().sort((a, b) => {
    const byPath = compareCodeUnits(a.path, b.path);
    if (byPath !== 0) return byPath;
    const byStage = compareCodeUnits(a.stage, b.stage);
    if (byStage !== 0) return byStage;
    const byCode = compareCodeUnits(a.code, b.code);
    if (byCode !== 0) return byCode;
    return compareCodeUnits(a.fieldPath ?? "", b.fieldPath ?? "");
  });
}

/**
 * Generates the built-in widget registry. Unexpected internal failures are
 * reported as a single safe diagnostic instead of leaking exception text.
 */
export async function generateWidgetRegistry(
  options: GenerateWidgetRegistryOptions = {},
): Promise<GenerateWidgetRegistryResult> {
  let repoRoot = options.repoRoot;
  if (repoRoot === undefined) {
    try {
      repoRoot = await findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
    } catch {
      repoRoot = undefined;
    }
  }
  if (repoRoot === undefined) {
    return {
      success: false,
      errors: [
        {
          path: ".",
          stage: "internal",
          code: "generation_failed",
          message: "Widget registry generation failed",
        },
      ],
    };
  }
  const generator = new Generator({
    repoRoot,
    widgetsDir: options.widgetsDir ?? path.join(repoRoot, "widgets"),
    sharedOut:
      options.sharedOut ?? path.join(repoRoot, "packages/shared/src/widgets/generated/registry.ts"),
    displayOut:
      options.displayOut ?? path.join(repoRoot, "apps/display/src/generated/widgetLoaders.ts"),
  });
  try {
    return await generator.run();
  } catch {
    await generator.removeTargets().catch(() => undefined);
    return {
      success: false,
      errors: [
        {
          path: ".",
          stage: "internal",
          code: "generation_failed",
          message: "Widget registry generation failed",
        },
      ],
    };
  }
}

async function main(argv: string[]): Promise<number> {
  const options: GenerateWidgetRegistryOptions = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) {
      process.stderr.write(`Missing value for ${arg}\n`);
      return 2;
    }
    switch (arg) {
      case "--widgets-dir":
        options.widgetsDir = value;
        break;
      case "--shared-out":
        options.sharedOut = value;
        break;
      case "--display-out":
        options.displayOut = value;
        break;
      case "--repo-root":
        options.repoRoot = value;
        break;
      default:
        process.stderr.write(`Unknown argument ${arg}\n`);
        return 2;
    }
    i++;
  }
  const result = await generateWidgetRegistry(options);
  if (!result.success) {
    for (const entry of result.errors) {
      const field = entry.fieldPath !== undefined ? ` ${entry.fieldPath}:` : "";
      process.stderr.write(
        `${entry.path} [${entry.stage}:${entry.code}]${field} ${entry.message}\n`,
      );
    }
    return 1;
  }
  process.stdout.write(`Generated widget registry: ${result.widgetIds.length} type(s).\n`);
  return 0;
}

const entryPath = process.argv[1];
if (entryPath !== undefined && import.meta.url === pathToFileURL(path.resolve(entryPath)).href) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      process.stderr.write("Widget registry generation failed\n");
      process.exitCode = 1;
    },
  );
}
