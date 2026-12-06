// Normalized device types — brand-agnostic shapes that every DeviceProvider emits.

import type { ConnectionState } from "./integrations.js";

/** Why a running driver is in "error": `cause` is the few words the badge
 *  shows, `detail` the sentence (what is wrong, where to fix it) it carries as
 *  its title and accessible name. One value, so the two cannot drift apart. */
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
  /** The base station's certificate, remembered on the first connection, for a
   *  provider that remembers one (Spectera). Outside `config` so the settings
   *  form, which posts `config` back whole, can never write it. Never sent to a
   *  client: see WirelessConnectionView. */
  tlsPin?: TlsPin | UnreadableTlsPin;
  /** Runtime-only: the certificate presented in place of the remembered one,
   *  while it is. */
  certificateChange?: CertificateChange | null;
}

/** A remembered certificate as wireless-connections.json keeps it. Its
 *  fingerprints are worked out from `certPem` on every load and never stored, so
 *  a hand-edited file or a restored backup cannot claim a key it does not hold. */
export interface StoredTlsPin {
  certPem: string;
  /** When the operator's server first trusted this key, ISO. Kept across a
   *  re-issue for the same key. */
  trustedAt: string;
}

/** A remembered certificate in wireless-connections.json that is not one (a
 *  damaged file), kept exactly as found so a save does not drop it. The driver
 *  is handed it and sends nothing until the operator trusts a certificate. */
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

/** What a driver that remembers certificates reports: a certificate to
 *  remember, or a change to the one it has (null when that ends). */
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

/**
 * The SSE channel carrying live per-channel wireless telemetry.
 *
 * Named here rather than at either end so the server that broadcasts it and the
 * hook that subscribes cannot drift apart on a string literal — which is how
 * the wireless widgets ended up pointed at a picker endpoint in the first place.
 */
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
  /** Battery runtime remaining, in whole minutes, when the device computes one.
   *  Percentage answers "how full"; this answers "will it last the service",
   *  which is the question Wireless Workbench puts on screen and the one an
   *  operator is actually asking. Null where the gear does not report it — a
   *  charge percentage is NOT a substitute, because runtime depends on the pack
   *  and the transmit power. */
  batteryMinutes: number | null;
  charging: boolean | null;
  frequencyLabel: string | null;
  audioLevel: number | null;
  /** The channel is muted, at the receiver or at the pack. A muted pack still
   *  reports five bars and a full battery, so on a stage display it looks
   *  perfect while nothing comes out of it. */
  muted?: boolean | null;
  /** Channel quality 0-5. NOT signal strength: it accounts for interference, so
   *  a pack can sit at five bars of RF with a quality of two. */
  quality?: number | null;
  /** The receiver reports RF interference on this channel. */
  interference?: boolean | null;
  /** Charger-bay telemetry (SBC-series chargers). null/absent for mics & IEMs. */
  cycles: number | null;
  health: number | null;
  tempC: number | null;
  /** Minutes until the docked pack is charged, where the charger computes one.
   *  Null on a bay that is full, empty or faulted — the charger answers "not
   *  applicable" there and a zero would read as "ready now". */
  timeToFullMinutes?: number | null;
  /** A short operator-readable fault, e.g. "Error 007". The only signal a charger
   *  bay or its battery is bad: a faulted bay still reports a battery as docked. */
  fault?: string | null;
  /** The charger is in storage mode — it charges to about 40% and stops. */
  storageMode?: boolean | null;
  updatedAt: string;
}

export interface DeviceChannel {
  id: string;
  label: string;
  /**
   * What this channel IS, so a picker can offer only the relevant ones.
   *
   * Without it the bindable list is undifferentiated, and the Mic channel widget
   * offered all twenty-four charger bays alongside the twelve mics — pick one
   * and the widget draws a dash for ever, because a bay has no RF and belongs to
   * `charger-battery` instead. It cannot be derived from the live telemetry,
   * which is the obvious shortcut: telemetry only exists for gear that has
   * reported, and binding a widget to a receiver still in its case is exactly
   * when a picker is used.
   */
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
  getConnectionState(): ConnectionState;
}
