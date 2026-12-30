import { mkdtemp, copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
const root = "C:/DVV/Github2026/Miroli/miroli-core";
const { buildApp } = await import("file://" + join(root, "apps/server/dist/app.js").replaceAll("\\","/"));
const dir = await mkdtemp(join(tmpdir(), "miroli-probe-"));
await copyFile(join(root, "examples/clock-demo/miroli.json"), join(dir, "miroli.json"));
const built = await buildApp({ logger: false, dataDir: dir, staticDirs: { displayDir: join(root,"apps/display/dist"), controlPanelDir: join(root,"apps/control-panel/dist") } });
const address = await built.app.listen({ host: "127.0.0.1", port: 0 });
built.displayStateService.selectPage("10000000-0000-4000-8000-000000000002");
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
await page.goto(new URL("/display/", address).href, { waitUntil: "domcontentloaded" });
await page.waitForFunction(() => document.querySelectorAll(".clock-second").length >= 3);
for (let i = 0; i < 6; i++) {
  const before = Date.now();
  const data = await page.evaluate(() => {
    const els = [...document.querySelectorAll(".clock-second")].map((e) => e.textContent);
    let rootText = "";
    for (const node of document.querySelectorAll("[data-instance-id]")) {
      for (const n of node.querySelectorAll("*")) if (n.shadowRoot) { rootText = n.shadowRoot.querySelector(".clock-second")?.textContent ?? ""; break; }
      break;
    }
    return { now: Date.now(), els, rootText };
  });
  const after = Date.now();
  const fmt = (t) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Moscow", second: "2-digit" }).format(t);
  console.log(JSON.stringify({ before, after, pageNow: data.now, els: data.els, expectedBefore: fmt(before), expectedPageNow: fmt(data.now), expectedAfter: fmt(after) }));
  await page.waitForTimeout(700);
}
await browser.close();
await built.close();
