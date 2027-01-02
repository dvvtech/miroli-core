import type { InjectionKey, Ref } from "vue";
import type {
  AccessRole,
  AccessSessionResponse,
  ConfigurationStatusResponse,
  HealthResponse,
} from "@miroli/shared";
import type { PanelFetch } from "./stores/panel.js";

export interface AccessDeviceEntry {
  id: string;
  name: string;
  role: AccessRole;
  createdAt: string;
  lastActivityAt: string;
  isCurrent: boolean;
  connected: boolean;
}

export interface PanelContext {
  panelFetch: PanelFetch;
  isCurrentSession: () => boolean;
  authorized: Ref<boolean>;
  isOwner: Ref<boolean>;
  isPanel: Ref<boolean>;
  isGuest: Ref<boolean>;
  canManageDevices: Ref<boolean>;
  currentRole: Ref<AccessRole | null>;
  commandsEnabled: Ref<boolean>;
  connectionState: Ref<"connected" | "connecting" | "disconnected">;
  accessCheckPending: Ref<boolean>;
  statusText: () => string;
  nowTick: Ref<number>;
  // access / devices (preserved MC-003I3 behaviour, owned by App shell)
  access: Ref<AccessSessionResponse | null>;
  accessLoadState: Ref<"loading" | "unavailable" | "ready">;
  storageClosed: Ref<boolean>;
  showLoginForm: Ref<boolean>;
  pin: Ref<string>;
  deviceNameInput: Ref<string>;
  redeeming: Ref<boolean>;
  redeemError: Ref<string | null>;
  inviteClosedNotice: Ref<string | null>;
  lockoutRemaining: Ref<number>;
  onPinInput: (e: Event) => void;
  submitRedeem: () => void;
  retryAccessNow: () => void;
  backgroundRefresh: (force?: boolean) => void;
  actionError: Ref<string | null>;
  busyAction: Ref<string | null>;
  devices: Ref<AccessDeviceEntry[] | null>;
  draftFor: (d: AccessDeviceEntry) => string;
  renameChanged: (d: AccessDeviceEntry) => boolean;
  onRenameInput: (id: string, e: Event) => void;
  submitRename: (d: AccessDeviceEntry) => void;
  pendingRevokeId: Ref<string | null>;
  confirmRevoke: (d: AccessDeviceEntry) => void;
  showRevokeOthersConfirm: Ref<boolean>;
  confirmRevokeOthers: () => void;
  confirmLogout: Ref<boolean>;
  submitLogout: () => void;
  inviteRole: Ref<"panel" | "display">;
  invite: Ref<AccessSessionResponse["invite"]>;
  inviteRemaining: Ref<number>;
  inviteNotice: Ref<string | null>;
  submitInvite: () => void;
  submitCancelInvite: () => void;
  confirmProtectionOff: Ref<boolean>;
  submitProtection: (enabled: boolean) => void;
  transfer: Ref<AccessSessionResponse["ownershipTransfer"]>;
  transferRemaining: Ref<number>;
  panelDevices: Ref<AccessDeviceEntry[]>;
  transferTargetId: Ref<string>;
  confirmTransfer: Ref<boolean>;
  submitProposeTransfer: () => void;
  submitCancelTransfer: (id: string) => void;
  submitAcceptTransfer: (id: string) => void;
  transferFromName: Ref<string>;
  transferToName: Ref<string>;
  focusTestId: (id: string) => void;
  // diagnostics
  health: Ref<HealthResponse | null>;
  healthError: Ref<string | null>;
  configStatus: Ref<ConfigurationStatusResponse | null>;
  configError: Ref<string | null>;
  retryNotice: Ref<string | null>;
  retrying: Ref<boolean>;
  refreshAll: () => void;
  retryConfig: () => void;
  lastSentAt: Ref<number | null>;
  sendTest: () => void;
  readyStatus: Ref<Extract<ConfigurationStatusResponse, { status: "ready" }> | null>;
  recoveryStatus: Ref<Extract<ConfigurationStatusResponse, { status: "recovery" }> | null>;
  notices: Ref<string[]>;
  recoveryMessage: (code: string) => string;
  warningMessage: (code: string) => string;
}

export const panelContextKey: InjectionKey<PanelContext> = Symbol("panelContext");
