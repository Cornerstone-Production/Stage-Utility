// Shared integration types — frontend mirrors these shapes exactly.

export type ConnectionState = "disconnected" | "connecting" | "connected" | "error";

export interface ConfigField {
  key: string;
  label: string;
  type: "text" | "password" | "number" | "select" | "ip-list" | "oauth-device";
  options?: { value: string; label: string }[];
  placeholder?: string;
  /** Optional longer explanation shown behind an "i" info popover next to the label. */
  help?: string;
  /** Pre-filled when nothing is saved; must equal the service's own fallback. Never overrides a saved value. */
  default?: string | number;
  /** Bounds for a `number` field, enforced by the input so the form and the service agree. */
  min?: number;
  max?: number;
  /** When present, blank is a setting and the field shows this hint. */
  unsetHint?: string;
  /** Show this field only while another field in the same card holds this value. Presentation only: a hidden field keeps its value. */
  showIf?: { key: string; equals: string };
}

export interface IntegrationDescriptor {
  id: string;
  kind: "lineup" | "wireless" | "control";
  label: string;
  description?: string;
  /** Docs paths are explicit because ids such as pvp differ from the page name. */
  docs: string;
  /** The other end connects to this server. */
  inbound?: boolean;
  /** The row is on while any one of its own connections or targets is on: each of
   *  those carries its own switch, and that is the only one there is. */
  enabledByList?: boolean;
  configSchema: ConfigField[];
}

/**
 * Does this integration have an enable switch of its own? Not one that dials us
 * (nothing gates the other end), and not one whose own list is the switch.
 * The card, the dialog and the server's refusal all ask this one question.
 */
export function hasEnableSwitch(descriptor: Pick<IntegrationDescriptor, "inbound" | "enabledByList">): boolean {
  return descriptor.inbound !== true && descriptor.enabledByList !== true;
}

export interface IntegrationState {
  id: string;
  enabled: boolean;
  connection: ConnectionState;
  message: string | null;
  /** Non-secret config values; secret fields masked as "••••" */
  config: Record<string, unknown>;
  /** Whether the operator has set this up, independent of the live connection. Computed in getStates(); stored entries omit it. */
  configured?: boolean;
  /** Mirrors the descriptor's `inbound`, since the context bar and health count read states, not descriptors. Computed in getStates(). */
  inbound?: boolean;
}
