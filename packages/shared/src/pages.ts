/**
 * Page-management contracts (MC-004A): the minimal page view panels may
 * see, the Configuration API envelopes, and the panel Socket.IO events.
 * Pure types only — browser-safe, no Node API.
 */

import type { PageRotationConfiguration } from "./configuration.js";

/** One page as listed for panels/guests: identity and name only. */
export interface PageSummary {
  id: string;
  name: string;
}

/**
 * Minimal current-page view. `currentPageId` is the page shown now;
 * `startPageId` is the configured startup page (`activePageId`).
 */
export interface PageCurrentView {
  currentPageId: string;
  startPageId: string;
  pages: PageSummary[];
  pageRotation: PageRotationConfiguration;
}

/** Switch outcome returned by the page HTTP endpoints. */
export interface PageSwitchResponse {
  changed: boolean;
  currentPageId: string;
}

/** Body of `POST /api/v1/pages/select`. */
export interface PageSelectRequest {
  pageId: string;
}

/**
 * `configuration:changed` payload: version facts only, never the
 * document. Sent exclusively to owner/trusted-panel sockets — guests
 * and displays never receive a generationId.
 */
export interface ConfigurationChangedPayload {
  generationId: string;
  revision: number;
}

/**
 * `page:changed` payload: the minimal page view. Sent to control-panel
 * sockets (trusted panels and open-mode guests); never to displays,
 * which keep using `display:state`.
 */
export type PageChangedPayload = PageCurrentView;

/** Error bodies of the Configuration/Page APIs: a stable machine code. */
export type ConfigurationApiErrorCode =
  | "invalid-body"
  | "unsupported-media-type"
  | "forbidden"
  | "invalid"
  | "conflict"
  | "not-ready"
  | "write-blocked"
  | "revision-overflow"
  | "busy"
  | "not-committed"
  | "commit-uncertain"
  | "page-not-found";

export interface ConfigurationApiErrorResponse {
  code: ConfigurationApiErrorCode;
  /** Current version facts; present only on `conflict`. */
  generationId?: string;
  revision?: number;
  /** Sanitized validation issues; present only on `invalid`. */
  issues?: Array<{ code: string; path: string }>;
}
