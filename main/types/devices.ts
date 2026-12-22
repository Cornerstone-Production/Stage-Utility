// Normalized device types — brand-agnostic shapes that every DeviceProvider emits.

import type { ConnectionState } from "./integrations.js";

export interface Failure {
  cause: string;
  detail: string;
}

export interface WirelessConnection {
  id: string;
  name: string;
  providerId: string;
  enabled: boolean;
  /** Runtime-only: current connection state. */
  connection: ConnectionState;
  /** Runtime-only: informational message (e.g. error text or stub notice). */
  message: string | null;
  /** Runtime-only: the short cause the badge shows when `message` is a driver's
   *  failure sentence. Absent for any other message. */
  cause?: string | null;
  /** Provider-specific configuration. */
  config: Record<string, unknown>;
  /** Keep tlsPin outside config so the settings form cannot write it. */
  tlsPin?: TlsPin | UnreadableTlsPin;
  certificateChange?: CertificateChange | null;
}

/** Fingerprints are derived on load. */
export interface StoredTlsPin {
  certPem: string;
  /** When the operator's server first trusted this key, ISO. Kept across a
   *  re-issue for the same key. */
  trustedAt: string;
}

/** Preserve unreadable pins so saving does not discard them. */
export interface UnreadableTlsPin {
  unreadable: unknown;
}

/** A remembered certificate, with its fingerprints. */
export interface TlsPin extends StoredTlsPin {
  /** The certificate's SHA-256, colon hex. */
  certSha256: string;
  /** Its public key's SHA-256: what trust follows. */
  spkiSha256: string;
}

/** A certificate for a different key, presented where the remembered one was. */
export interface CertificateChange {
  presentedSha256: string;
  /** When the presented certificate became valid, ISO. */
  presentedValidFrom: string;
  rememberedSha256: string;
  rememberedAt: string;
}

export type CertificateEvent = { pin: TlsPin } | { change: CertificateChange | null };

/** The answer to the operator trusting a presented certificate. */
export type TrustOutcome = { ok: true } | { ok: false; reason: string };

/**
 * A connection as the API and the wireless:connections-changed broadcast carry
 * it: credentials masked, and the remembered certificate reduced to what the
 * panel shows. `certificate` is there only for a provider that remembers one,
 * null until it has.
 */
export interface WirelessConnectionView extends Omit<WirelessConnection, "tlsPin"> {
  certificate?: { sha256: string; trustedAt: string } | null;
}

/** SSE channel for live wireless telemetry. */
export const WIRELESS_STATUS_CHANNEL = "wireless:channels";

/** The SSE channel carrying every charger bay (ChargerBayDTO[]), on change.
 *  Separate from WIRELESS_STATUS_CHANNEL, which leaves chargers out on purpose. */
export const CHARGER_BAYS_CHANNEL = "wireless:chargers";

export interface DeviceStatus {
  channelId: string;
  name: string | null;
  deviceType: "receiver" | "iem" | "charger" | string;
  online: boolean;
  rfBars: number | null;
  rfLevelDbm: number | null;
  battery: number | null;
  /** Remaining minutes cannot be derived from battery percentage. */
  batteryMinutes: number | null;
  charging: boolean | null;
  frequencyLabel: string | null;
  audioLevel: number | null;
  /** A muted pack can still report a full battery. */
  muted?: boolean | null;
  /** Quality accounts for interference beyond signal strength. */
  quality?: number | null;
  /** The receiver reports RF interference on this channel. */
  interference?: boolean | null;
  /** Charger-bay telemetry (SBC-series chargers). null/absent for mics & IEMs. */
  cycles: number | null;
  health: number | null;
  tempC: number | null;
  /** Full, empty and faulted bays report no time to full. */
  timeToFullMinutes?: number | null;
  /** Faulted bays still report a docked battery. */
  fault?: string | null;
  /** Storage mode stops at about 40% charge. */
  storageMode?: boolean | null;
  updatedAt: string;
}

export interface DeviceChannel {
  id: string;
  label: string;
  /** Pickers use deviceType to filter channels because telemetry cannot determine it. */
  deviceType: "receiver" | "iem" | "charger";
}

export interface DeviceProvider {
  readonly id: string;
  readonly label: string;
  connect(cfg: Record<string, unknown>): Promise<void>;
  disconnect(): Promise<void>;
  listChannels(): Promise<DeviceChannel[]>;
  onStatus(cb: (s: DeviceStatus) => void): void;
  /** Register a callback that fires whenever the provider's connection state transitions. */
  onConnectionStateChange(cb: (state: ConnectionState, failure: Failure | null) => void): void;
  /** What the driver says is wrong while it is in "error"; null otherwise. */
  getConnectionFailure(): Failure | null;
  /** Register a callback for a certificate learned or changed. Only a provider
   *  that remembers a certificate has this. */
  onCertificate?(cb: (event: CertificateEvent) => void): void;
  /** Read the certificate presented now and trust it if it is still `sha256`.
   *  Only a provider that remembers a certificate has this. */
  trustPresented?(sha256: string): Promise<TrustOutcome>;
  /** Ask the device something read-only on the running connection and wait up
   *  to `timeoutMs` for an answer; the failure, or null when it answered. Only a
   *  driver with no silence watchdog of its own has this: for the others a
   *  "connected" state is already recent proof. */
  check?(timeoutMs: number): Promise<Failure | null>;
  /** Run a queued reconnect now rather than when its back-off ends; false when
   *  none is queued. A test uses it so a fixed fault reads as fixed. */
  retryNow?(): boolean;
  getConnectionState(): ConnectionState;
}
