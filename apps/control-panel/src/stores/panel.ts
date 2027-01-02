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
  sessionMark: number;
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
    sessionMark: 0,
  }),
  getters: {
    config: (s) => s.doc?.configuration ?? null,
    currentPageId: (s) => s.pageView?.currentPageId ?? null,
    pages: (s) => s.doc?.configuration.pages ?? [],
    stale: (s) => s.docStale || s.pagesStale,
  },
  actions: {
    /** A chain started under an older mark must not continue (R2 §2). */
    alive(mark: number, isCurrent: () => boolean): boolean {
      return mark === this.sessionMark && isCurrent();
    },
    /** Adopt a doc fetched explicitly by a conflict-reread flow. */
    adoptDoc(doc: ConfirmedDoc): void {
      this.doc = doc;
      this.docWriteMark += 1;
      this.docStale = false;
    },
    clearAll(): void {
      this.sessionMark += 1;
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
      const mark = this.sessionMark;
      // A page event (or a completed POST) newer than this GET must not be
      // rolled back by the GET snapshot; re-read instead of repeating any
      // command. Bounded retries while events keep arriving.
      for (let attempt = 0; attempt < 3; attempt++) {
        if (!this.alive(mark, isCurrent)) return false;
        const seq = ++this.pagesSeq;
        const eventsAtStart = this.pageEventSeq;
        try {
          const res = await fetchFn("/api/v1/pages/current", { cache: "no-store" });
          const body = await parseBody(res);
          if (!this.alive(mark, isCurrent)) return false;
          if (seq !== this.pagesSeq) return false;
          if (this.pageEventSeq !== eventsAtStart) continue;
          if (!res.ok || !body) {
            this.pagesStale = true;
            return false;
          }
          this.pageView = body as unknown as PageCurrentView;
          this.pageEventSeq += 1;
          this.pagesStale = false;
          return true;
        } catch {
          if (seq === this.pagesSeq && this.alive(mark, isCurrent)) this.pagesStale = true;
          return false;
        }
      }
      if (this.alive(mark, isCurrent)) this.pagesStale = true;
      return false;
    },
    async loadDoc(fetchFn: PanelFetch, isCurrent: () => boolean): Promise<boolean> {
      const mark = this.sessionMark;
      if (!this.alive(mark, isCurrent)) return false;
      const seq = ++this.docSeq;
      const markAtStart = this.docWriteMark;
      try {
        const res = await fetchFn("/api/v1/configuration", { cache: "no-store" });
        const body = await parseBody(res);
        if (seq !== this.docSeq || !this.alive(mark, isCurrent)) return false;
        if (res.status === 403) {
          this.doc = null;
          this.docStale = false;
          return false;
        }
        if (!res.ok || !body || typeof body.configuration !== "object") {
          this.docStale = true;
          return false;
        }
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
        if (seq === this.docSeq && this.alive(mark, isCurrent)) this.docStale = true;
        return false;
      }
    },
    /** Re-read both projections (owner/panel doc only when a doc is held). */
    async resync(
      fetchFn: PanelFetch,
      isCurrent: () => boolean,
      opts: { doc: boolean },
    ): Promise<void> {
      const mark = this.sessionMark;
      if (!this.alive(mark, isCurrent)) return;
      await this.loadPages(fetchFn, isCurrent);
      // Session may have ended (logout/guest/other profile) during the
      // pages read: never start a document read for the new session here.
      if (!this.alive(mark, isCurrent)) return;
      if (opts.doc) await this.loadDoc(fetchFn, isCurrent);
    },
    async switchPage(
      fetchFn: PanelFetch,
      kind: "next" | "previous" | "select",
      pageId: string | undefined,
      isCurrent: () => boolean,
    ): Promise<SaveOutcome> {
      if (this.switching) return "busy";
      const mark = this.sessionMark;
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
        if (seq !== this.switchSeq || !this.alive(mark, isCurrent)) return "busy";
        // A page event arrived while the POST was in flight: order is
        // ambiguous (the event has no version). Re-read, never repeat.
        // A 2xx without a readable currentPageId does not prove success.
        if (this.pageEventSeq !== eventsAtStart) {
          await this.loadPages(fetchFn, isCurrent);
          if (!res.ok) return outcomeForCode(res.status, String(body?.code ?? ""));
          return typeof body?.currentPageId === "string" ? "saved" : "uncertain";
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
        if (this.pageView) {
          this.pageView = { ...this.pageView, currentPageId: current };
          this.pageEventSeq += 1;
        } else await this.loadPages(fetchFn, isCurrent);
        return "saved";
      } catch {
        if (seq === this.switchSeq && this.alive(mark, isCurrent))
          await this.loadPages(fetchFn, isCurrent);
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
      const mark = this.sessionMark;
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
        if (mine && this.alive(mark, isCurrent))
          await this.resync(fetchFn, isCurrent, { doc: true });
        return "uncertain";
      }
      const body = await parseBody(res);
      const mine = seq === this.saveSeq;
      if (mine) this.saving = false;
      if (!mine || !this.alive(mark, isCurrent)) return "busy";
      if (
        res.ok &&
        body &&
        (body.status === "saved" || body.status === "unchanged") &&
        typeof body.configuration === "object" &&
        body.configuration !== null
      ) {
        const respDoc: ConfirmedDoc = {
          generationId: String(body.generationId ?? base.generationId),
          revision: Number(body.revision ?? base.revision),
          configuration: body.configuration as MiroliConfiguration,
        };
        const cur = this.doc;
        const curIsNewer =
          cur !== null &&
          cur !== base &&
          !(cur.generationId === respDoc.generationId && cur.revision < respDoc.revision);
        if (curIsNewer) {
          // A GET adopted a newer (or newer-generation) document while the
          // PUT was in flight. The PUT did commit, but its response must
          // not roll the confirmed state back. Re-read if still stale.
          if (this.docStale && this.alive(mark, isCurrent)) await this.loadDoc(fetchFn, isCurrent);
          return "saved";
        }
        this.doc = respDoc;
        this.docWriteMark += 1;
        // Bring both projections to server state: a concurrent page event
        // or configuration change may have arrived during the flight
        // (e.g. deletion of the current page).
        const needPages = this.pagesStale;
        const needDoc = this.docStale;
        this.docStale = false;
        if (needPages || needDoc) {
          await this.loadPages(fetchFn, isCurrent);
          if (needDoc && this.alive(mark, isCurrent)) await this.loadDoc(fetchFn, isCurrent);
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
        // Deferred sync: a configuration:changed arrived during saving.
        // Refresh the confirmed document (form drafts are kept by views
        // through their pinned snapshots); never auto-repeat the PUT.
        if (this.alive(mark, isCurrent)) await this.loadDoc(fetchFn, isCurrent);
        return "conflict";
      }
      if (outcome === "uncertain" || outcome === "not-committed") {
        if (this.alive(mark, isCurrent)) {
          if (outcome === "uncertain") await this.resync(fetchFn, isCurrent, { doc: true });
          else if (this.docStale) await this.loadDoc(fetchFn, isCurrent);
        }
        return outcome;
      }
      // Other failures (422/403/409 write-blocked/503 not-ready...): honor a
      // deferred configuration sync that arrived during the flight.
      if (this.docStale && this.alive(mark, isCurrent)) await this.loadDoc(fetchFn, isCurrent);
      return outcome;
    },
  },
});
