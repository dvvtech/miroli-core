export interface EditGuardInput {
  /** Owner or trusted panel with a readable document. */
  canEditRole: boolean;
  /** Socket connected. */
  connected: boolean;
  /** Session check in flight. */
  accessPending: boolean;
  /** Another save is in flight. */
  saving: boolean;
  /** Configuration write obstacles reported by the backend. */
  writeBlocked: boolean;
}

/** Single gate for every mutating panel action (R2 §4). Manual page
 * switching intentionally does not use this gate: a write block does not
 * revoke the allowed manual switch. */
export function editAllowed(i: EditGuardInput): boolean {
  return i.canEditRole && i.connected && !i.accessPending && !i.saving && !i.writeBlocked;
}
