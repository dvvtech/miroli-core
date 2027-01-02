import { defineStore } from "pinia";
import type { MiroliConfiguration, PageCurrentView } from "@miroli/shared";
import { cloneConfig } from "../lib/pageOps.js";

export interface ConfirmedDoc {
  generationId: string;
  revision: number;
  configuration: MiroliConfiguration;
}
export type PanelFetch = (url: string, init?: RequestInit) => Promise<Response>;
export type SaveOutcome =
  "saved" | "conflict" | "forbidden" | "invalid" | "uncertain" | "busy" | "error";

interface State {
  doc: ConfirmedDoc | null;
  pageView: PageCurrentView | null;
  stale: boolean;
  saving: boolean;
  switching: boolean;
  loadError: string | null;
}

let loadSeq = 0;
let switchSeq = 0;
let saveSeq = 0;

async function parseBody(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const b: unknown = await res.json();
    return typeof b === "object" && b !== null ? (b as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export const usePanelStore = defineStore("panel", {
  state: (): State => ({
    doc: null,
    pageView: null,
    stale: false,
    saving: false,
    switching: false,
    loadError: null,
  }),
  getters: {
    config: (s) => s.doc?.configuration ?? null,
    currentPageId: (s) => s.pageView?.currentPageId ?? null,
    pages: (s) => s.doc?.configuration.pages ?? [],
  },
  actions: {
    clearAll(): void {
      loadSeq += 1;
      switchSeq += 1;
      saveSeq += 1;
      this.doc = null;
      this.pageView = null;
      this.stale = false;
      this.saving = false;
      this.switching = false;
      this.loadError = null;
    },
    markStale(): void {
      this.stale = true;
    },
    applyPageChanged(view: PageCurrentView): void {
      // Ignore a payload that is strictly older than what we already show
      // is impossible to prove (no version); callers re-read on ambiguity.
      this.pageView = view;
      this.stale = false;
    },
    async loadPages(fetchFn: PanelFetch, isCurrent: () => boolean): Promise<boolean> {
      const seq = ++loadSeq;
      try {
        const res = await fetchFn("/api/v1/pages/current", { cache: "no-store" });
        const body = await parseBody(res);
        if (seq !== loadSeq || !isCurrent() || !res.ok || !body) return false;
        this.pageView = body as unknown as PageCurrentView;
        this.stale = false;
        return true;
      } catch {
        if (seq === loadSeq && isCurrent()) this.stale = true;
        return false;
      }
    },
    async loadDoc(fetchFn: PanelFetch, isCurrent: () => boolean): Promise<boolean> {
      const seq = ++loadSeq;
      try {
        const res = await fetchFn("/api/v1/configuration", { cache: "no-store" });
        const body = await parseBody(res);
        if (seq !== loadSeq || !isCurrent()) return false;
        if (res.status === 403) {
          this.doc = null;
          return false;
        }
        if (!res.ok || !body || typeof body.configuration !== "object") return false;
        this.doc = body as unknown as ConfirmedDoc;
        this.stale = false;
        this.loadError = null;
        return true;
      } catch {
        if (seq === loadSeq && isCurrent()) this.stale = true;
        return false;
      }
    },
    async switchPage(
      fetchFn: PanelFetch,
      kind: "next" | "previous" | "select",
      pageId: string | undefined,
      isCurrent: () => boolean,
    ): Promise<SaveOutcome> {
      if (this.switching) return "busy";
      const seq = ++switchSeq;
      this.switching = true;
      const path =
        kind === "select"
          ? "/api/v1/pages/select"
          : kind === "next"
            ? "/api/v1/pages/next"
            : "/api/v1/pages/previous";
      try {
        const res = await fetchFn(path, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Miroli-Action": "page-switch" },
          body: JSON.stringify(kind === "select" ? { pageId } : {}),
          cache: "no-store",
        });
        const body = await parseBody(res);
        if (seq !== switchSeq || !isCurrent()) return "busy";
        if (!res.ok) {
          const code = String(body?.code ?? "");
          if (code === "page-not-found") {
            await this.loadPages(fetchFn, isCurrent);
            return "error";
          }
          if (res.status === 403) return "forbidden";
          if (res.status === 409) return "busy";
          return "error";
        }
        const current = body?.currentPageId;
        if (typeof current === "string") {
          if (this.pageView) this.pageView = { ...this.pageView, currentPageId: current };
          else await this.loadPages(fetchFn, isCurrent);
        }
        return "saved";
      } catch {
        // Uncertain: never repeat the command; re-read confirmed state once.
        if (seq === switchSeq && isCurrent()) await this.loadPages(fetchFn, isCurrent);
        return "uncertain";
      } finally {
        if (seq === switchSeq) this.switching = false;
      }
    },
    async save(
      fetchFn: PanelFetch,
      mutate: (draft: MiroliConfiguration) => void,
      isCurrent: () => boolean,
    ): Promise<SaveOutcome> {
      if (this.saving || !this.doc) return this.saving ? "busy" : "error";
      const seq = ++saveSeq;
      const base = this.doc;
      const draft = cloneConfig(base.configuration);
      mutate(draft);
      // The document revision field must echo the expected revision.
      draft.revision = base.revision;
      this.saving = true;
      let res: Response;
      try {
        res = await fetchFn("/api/v1/configuration", {
          method: "PUT",
          headers: { "Content-Type": "application/json", "X-Miroli-Action": "configuration-save" },
          body: JSON.stringify({
            generationId: base.generationId,
            revision: base.revision,
            configuration: draft,
          }),
          cache: "no-store",
        });
      } catch {
        if (seq === saveSeq) this.saving = false;
        // Uncertain outcome: re-read once, never auto-retry the PUT.
        if (isCurrent()) await this.loadDoc(fetchFn, isCurrent);
        return "uncertain";
      }
      const body = await parseBody(res);
      if (seq !== saveSeq) return "busy";
      this.saving = false;
      if (!isCurrent()) return "busy";
      if (res.ok && body && (body.status === "saved" || body.status === "unchanged")) {
        this.doc = {
          generationId: String(body.generationId ?? base.generationId),
          revision: Number(body.revision ?? base.revision),
          configuration: body.configuration as MiroliConfiguration,
        };
        this.stale = false;
        return "saved";
      }
      const code = String(body?.code ?? "");
      if (res.status === 409 && code === "conflict") {
        this.stale = true;
        return "conflict";
      }
      if (res.status === 403) return "forbidden";
      if (res.status === 422) return "invalid";
      if (res.status === 503 && (code === "commit-uncertain" || code === "not-committed")) {
        if (isCurrent()) await this.loadDoc(fetchFn, isCurrent);
        return "uncertain";
      }
      if (res.status === 409) return code === "busy" ? "busy" : "error";
      if (res.status === 503) return "error";
      return "error";
    },
  },
});
