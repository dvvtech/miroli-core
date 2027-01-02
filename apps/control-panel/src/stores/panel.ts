import { defineStore } from "pinia";
import type { MiroliConfiguration, PageCurrentView } from "@miroli/shared";
import { cloneConfig } from "../lib/pageOps.js";

export interface ConfirmedDoc {
  generationId: string;
  revision: number;
  configuration: MiroliConfiguration;
}
export interface ExpectedVersion {
  generationId: string;
  revision: number;
}
export type PanelFetch = (url: string, init?: RequestInit) => Promise<Response>;
export type SaveOutcome =
  | "saved"
  | "conflict"
  | "forbidden"
  | "invalid"
  | "uncertain"
  | "busy"
  | "not-ready"
  | "write-blocked"
  | "revision-overflow"
  | "not-committed"
  | "page-not-found"
  | "error";

interface State {
  doc: ConfirmedDoc | null;
  pageView: PageCurrentView | null;
  docStale: boolean;
  pagesStale: boolean;
  saving: boolean;
  switching: boolean;
  loadError: string | null;
  docSeq: number;
  pagesSeq: number;
  switchSeq: number;
  saveSeq: number;
  docWriteMark: number;
  pageEventSeq: number;
}

async function parseBody(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const b: unknown = await res.json();
    return typeof b === "object" && b !== null ? (b as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function outcomeForCode(status: number, code: string): SaveOutcome {
  if (status === 403) return "forbidden";
  if (status === 404 || code === "page-not-found") return "page-not-found";
  if (status === 422) return "invalid";
  if (code === "write-blocked") return "write-blocked";
  if (code === "revision-overflow") return "revision-overflow";
  if (code === "not-committed") return "not-committed";
  if (code === "commit-uncertain") return "uncertain";
  if (code === "not-ready") return "not-ready";
  if (status === 409 && code === "busy") return "busy";
  if (status === 503) return "error";
  return "error";
}

export const usePanelStore = defineStore("panel", {
  state: (): State => ({
    doc: null,
    pageView: null,
    docStale: false,
    pagesStale: false,
    saving: false,
    switching: false,
    loadError: null,
    docSeq: 0,
    pagesSeq: 0,
    switchSeq: 0,
    saveSeq: 0,
    docWriteMark: 0,
    pageEventSeq: 0,
  }),
  getters: {
    config: (s) => s.doc?.configuration ?? null,
    currentPageId: (s) => s.pageView?.currentPageId ?? null,
    pages: (s) => s.doc?.configuration.pages ?? [],
    stale: (s) => s.docStale || s.pagesStale,
  },
  actions: {
    clearAll(): void {
      this.docSeq += 1;
      this.pagesSeq += 1;
      this.switchSeq += 1;
      this.saveSeq += 1;
      this.docWriteMark += 1;
      this.pageEventSeq += 1;
      this.doc = null;
      this.pageView = null;
      this.docStale = false;
      this.pagesStale = false;
      this.saving = false;
      this.switching = false;
      this.loadError = null;
    },
    markDocStale(): void {
      this.docStale = true;
    },
    markStale(): void {
      this.docStale = true;
      this.pagesStale = true;
    },
    /** Server page event: fresh for the pages projection only. */
    applyPageChanged(view: PageCurrentView): void {
      this.pageView = view;
      this.pageEventSeq += 1;
      this.pagesStale = false;
    },
    noteConfigurationChanged(generationId: string, revision: number): void {
      const doc = this.doc;
      if (!doc) {
        this.docStale = true;
        return;
      }
      if (doc.generationId !== generationId) {
        // Revisions of different generations are not one scale.
        this.docStale = true;
      } else if (revision > doc.revision) {
        this.docStale = true;
      }
    },
    isNewerDoc(incoming: ConfirmedDoc): boolean {
      const cur = this.doc;
      if (!cur) return true;
      if (cur.generationId !== incoming.generationId) return true;
      return incoming.revision >= cur.revision;
    },
    async loadPages(fetchFn: PanelFetch, isCurrent: () => boolean): Promise<boolean> {
      const seq = ++this.pagesSeq;
      try {
        const res = await fetchFn("/api/v1/pages/current", { cache: "no-store" });
        const body = await parseBody(res);
        if (seq !== this.pagesSeq || !isCurrent() || !res.ok || !body) return false;
        this.pageView = body as unknown as PageCurrentView;
        this.pagesStale = false;
        return true;
      } catch {
        if (seq === this.pagesSeq && isCurrent()) this.pagesStale = true;
        return false;
      }
    },
    async loadDoc(fetchFn: PanelFetch, isCurrent: () => boolean): Promise<boolean> {
      const seq = ++this.docSeq;
      const markAtStart = this.docWriteMark;
      try {
        const res = await fetchFn("/api/v1/configuration", { cache: "no-store" });
        const body = await parseBody(res);
        if (seq !== this.docSeq || !isCurrent()) return false;
        if (res.status === 403) {
          if (seq === this.docSeq && isCurrent()) this.doc = null;
          return false;
        }
        if (!res.ok || !body || typeof body.configuration !== "object") return false;
        const incoming = body as unknown as ConfirmedDoc;
        if (typeof incoming.generationId !== "string" || typeof incoming.revision !== "number")
          return false;
        // A PUT committed while this GET was in flight wins unless the GET
        // snapshot is at least as new (same generation, >= revision).
        const wroteDuringFlight = this.docWriteMark !== markAtStart;
        if (
          this.doc &&
          this.doc.generationId === incoming.generationId &&
          incoming.revision < this.doc.revision
        ) {
          return false;
        }
        if (wroteDuringFlight && this.doc && !this.isNewerDoc(incoming)) return false;
        if (wroteDuringFlight && this.doc && this.doc.generationId !== incoming.generationId) {
          // Different generation read started before our commit: cannot prove
          // it includes the commit, keep the committed document.
          return false;
        }
        this.doc = incoming;
        this.docWriteMark += 1;
        this.docStale = false;
        this.loadError = null;
        return true;
      } catch {
        if (seq === this.docSeq && isCurrent()) this.docStale = true;
        return false;
      }
    },
    /** Re-read both projections (owner/panel doc only when a doc is held). */
    async resync(
      fetchFn: PanelFetch,
      isCurrent: () => boolean,
      opts: { doc: boolean },
    ): Promise<void> {
      const hadDoc = this.doc !== null;
      await this.loadPages(fetchFn, isCurrent);
      if (opts.doc && (hadDoc || this.docStale)) await this.loadDoc(fetchFn, isCurrent);
      else if (opts.doc && !hadDoc) await this.loadDoc(fetchFn, isCurrent);
    },
    async switchPage(
      fetchFn: PanelFetch,
      kind: "next" | "previous" | "select",
      pageId: string | undefined,
      isCurrent: () => boolean,
    ): Promise<SaveOutcome> {
      if (this.switching) return "busy";
      const seq = ++this.switchSeq;
      const eventsAtStart = this.pageEventSeq;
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
        if (seq !== this.switchSeq || !isCurrent()) return "busy";
        // A page event arrived while the POST was in flight: order is
        // ambiguous (the event has no version). Re-read, never repeat.
        if (this.pageEventSeq !== eventsAtStart) {
          await this.loadPages(fetchFn, isCurrent);
          return res.ok ? "saved" : outcomeForCode(res.status, String(body?.code ?? ""));
        }
        if (!res.ok) {
          const outcome = outcomeForCode(res.status, String(body?.code ?? ""));
          if (outcome === "page-not-found") await this.loadPages(fetchFn, isCurrent);
          return outcome;
        }
        const current = body?.currentPageId;
        if (typeof current !== "string") {
          await this.loadPages(fetchFn, isCurrent);
          return "uncertain";
        }
        if (this.pageView) this.pageView = { ...this.pageView, currentPageId: current };
        else await this.loadPages(fetchFn, isCurrent);
        return "saved";
      } catch {
        if (seq === this.switchSeq && isCurrent()) await this.loadPages(fetchFn, isCurrent);
        return "uncertain";
      } finally {
        if (seq === this.switchSeq) this.switching = false;
      }
    },
    async save(
      fetchFn: PanelFetch,
      mutate: (draft: MiroliConfiguration) => void,
      isCurrent: () => boolean,
      expected?: ExpectedVersion | null,
    ): Promise<SaveOutcome> {
      if (this.saving) return "busy";
      if (!this.doc) return "error";
      // Pinned form version must still be the confirmed version; never
      // silently re-base stale edits onto a fresh revision.
      if (
        expected &&
        (expected.generationId !== this.doc.generationId || expected.revision !== this.doc.revision)
      ) {
        this.docStale = true;
        return "conflict";
      }
      const seq = ++this.saveSeq;
      const base = this.doc;
      const draft = cloneConfig(base.configuration);
      mutate(draft);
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
        const mine = seq === this.saveSeq;
        if (mine) this.saving = false;
        if (mine && isCurrent()) await this.resync(fetchFn, isCurrent, { doc: true });
        return "uncertain";
      }
      const body = await parseBody(res);
      const mine = seq === this.saveSeq;
      if (mine) this.saving = false;
      if (!mine || !isCurrent()) return "busy";
      if (
        res.ok &&
        body &&
        (body.status === "saved" || body.status === "unchanged") &&
        typeof body.configuration === "object" &&
        body.configuration !== null
      ) {
        this.doc = {
          generationId: String(body.generationId ?? base.generationId),
          revision: Number(body.revision ?? base.revision),
          configuration: body.configuration as MiroliConfiguration,
        };
        this.docWriteMark += 1;
        // Bring both projections to server state: a concurrent page event
        // or configuration change may have arrived during the flight
        // (e.g. deletion of the current page).
        const needPages = this.pagesStale;
        const needDoc = this.docStale;
        this.docStale = false;
        if (needPages || needDoc) {
          await this.loadPages(fetchFn, isCurrent);
          if (needDoc && isCurrent()) await this.loadDoc(fetchFn, isCurrent);
        }
        return "saved";
      }
      if (res.ok) {
        // Unreadable success body: do not claim success, verify by re-read.
        await this.resync(fetchFn, isCurrent, { doc: true });
        return "uncertain";
      }
      const code = String(body?.code ?? "");
      const outcome = outcomeForCode(res.status, code);
      if (outcome === "conflict" || (res.status === 409 && code === "conflict")) {
        this.docStale = true;
        return "conflict";
      }
      if (outcome === "uncertain" || outcome === "not-committed") {
        if (outcome === "uncertain" && isCurrent())
          await this.resync(fetchFn, isCurrent, { doc: true });
        return outcome;
      }
      return outcome;
    },
  },
});
