// DeviceManager — manages MULTIPLE provider instances, one per wireless
// connection. Channels from all connected providers are namespaced as
// `${connectionId}::${providerChannelId}` before reaching StageController.

import { sameJson } from "./canonical-json.js";
import { errorMessage } from "./errors.js";
import type { CertificateEvent, DeviceChannel, DeviceProvider, Failure, TrustOutcome, WirelessConnection } from "../types/devices.js";
import type { ConnectionState } from "../types/integrations.js";
import { providerRegistry } from "../providers/registry.js";
import { stageController } from "./stage-controller.js";
import { scrub, scrubCause, scrubError } from "./scrub.js";

/** How often a test looks again at a connection that is still connecting. */
const CHECK_POLL_MS = 250;

/** The provider and settings a provider was connected with. */
export interface ConnectedWith {
  providerId: string;
  config: Record<string, unknown>;
}

/** A config as a reconnect decision reads it: a blank value is the same
 *  setting as none, which is what the panel saves for a field it shows empty. */
function meaningful(config: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(config).filter(([, v]) => v !== "" && v !== null && v !== undefined));
}

interface RuntimeEntry {
  provider: DeviceProvider;
  connectionId: string;
  connectionName: string;
  /** What the provider was connected with: a connection whose provider or
   *  settings differ from these is reconnected. */
  providerId: string;
  config: Record<string, unknown>;
}

/** A driver's failure as the runtime fields of a connection: the sentence is its
 *  `message`, the few words for the badge its `cause`. Null clears both. */
export function failureFields(failure: Failure | null): { message: string | null; cause: string | null } {
  return { message: failure?.detail ?? null, cause: failure?.cause ?? null };
}

export class DeviceManager {
  // connectionId → live provider entry
  private entries = new Map<string, RuntimeEntry>();

  // connectionId → the one provider whose callbacks still count: set when it is
  // created, so a connect in flight reports, and cleared once it is stopped. A
  // replaced or stopped provider's late frames are dropped.
  private current = new Map<string, DeviceProvider>();

  // Global metering/polling interval (ms) applied to every provider on connect.
  private meterRateMs = 1000;

  // Optional listener notified whenever a provider's connection state changes.
  private connectionStateListener:
    | ((connId: string, state: ConnectionState, failure: Failure | null) => void)
    | null = null;

  // Notified when a provider learns, or sees a change to, the certificate its device presents.
  private certificateListener: ((connId: string, event: CertificateEvent, from: ConnectedWith) => void) | null = null;

  /** Register a listener for async connection-state transitions. */
  setConnectionStateListener(
    cb: (connId: string, state: ConnectionState, failure: Failure | null) => void,
  ): void {
    this.connectionStateListener = cb;
  }

  /** Register a listener for certificates learned or changed. `from` is what
   *  that provider was connected with, which may no longer be the connection's. */
  setCertificateListener(cb: (connId: string, event: CertificateEvent, from: ConnectedWith) => void): void {
    this.certificateListener = cb;
  }

  /** Ask a running connection's provider to trust the certificate presented
   *  now, if it is still `sha256`. */
  async trustCertificate(connId: string, sha256: string): Promise<TrustOutcome> {
    const provider = this.entries.get(connId)?.provider;
    if (!provider?.trustPresented) return { ok: false, reason: "The connection is not running. Turn it on first." };
    return provider.trustPresented(sha256);
  }

  /**
   * Test a running connection: wait out a connect in flight, then ask the
   * driver, on its own connection, whether the device answers. Null when the
   * connection is not running; a test never opens a second session to a device.
   */
  async check(connId: string, timeoutMs: number): Promise<{ ok: boolean; message: string } | null> {
    const provider = this.entries.get(connId)?.provider;
    if (!provider) return null;
    // A fault the operator just fixed should not wait out the back-off to show it.
    if (provider.getConnectionState() === "error") provider.retryNow?.();
    let waited = 0;
    while (provider.getConnectionState() === "connecting" && waited < timeoutMs) {
      await new Promise((resolve) => setTimeout(resolve, CHECK_POLL_MS));
      waited += CHECK_POLL_MS;
    }
    const state = provider.getConnectionState();
    if (state !== "connected") {
      const said = provider.getConnectionFailure()?.detail;
      return { ok: false, message: said ?? (state === "connecting" ? `Still connecting after ${timeoutMs / 1000} s` : "Not connected") };
    }
    const failure = (await provider.check?.(Math.max(timeoutMs - waited, CHECK_POLL_MS))) ?? null;
    return failure ? { ok: false, message: failure.detail } : { ok: true, message: "Connected" };
  }

  /** Set the global metering interval. Takes effect for connections opened after this. */
  setMeterRate(ms: number): void {
    this.meterRateMs = Math.max(0, Math.floor(ms));
    console.log(`[device-manager] meter rate set to ${this.meterRateMs}ms`);
  }

  async start(): Promise<void> {
    console.log("[device-manager] start");
  }

  async stop(): Promise<void> {
    console.log("[device-manager] stop — disconnecting all connections");
    await this.disconnectAll();
  }

  /**
   * Reconcile live provider instances to match the given enabled connections.
   * - Connections added/changed: connect the new provider.
   * - Connections removed or disabled: disconnect + drop.
   * - Stub providers (no driver): do NOT connect; leave runtime status as-is
   *   (caller sets message = "driver arrives in a future update").
   *
   * Mutates the `connection` and `message` fields of each WirelessConnection
   * in-place so callers can read updated runtime state immediately.
   */
  async applyConnections(connections: WirelessConnection[]): Promise<void> {
    console.log(`[device-manager] applyConnections — ${connections.length} connection(s)`);

    // Publish connectionId→name so charger bays can be labeled by the user's
    // connection name (unambiguous) rather than an arbitrary sort-order index.
    stageController.setConnectionNames(new Map(connections.map((c) => [c.id, c.name])));

    // The connections that should be running, and each entry that should not:
    // removed, disabled, or connected with a provider or settings it no longer
    // has. A running driver keeps the address and password it was connected
    // with, so an edit reaches it only by reconnecting.
    const wanted = new Map(connections.filter((c) => c.enabled && providerRegistry.hasDriver(c.providerId)).map((c) => [c.id, c]));
    for (const [id, entry] of this.entries) {
      const conn = wanted.get(id);
      if (conn && conn.providerId === entry.providerId && sameJson(meaningful(conn.config), meaningful(entry.config))) continue;
      console.log(`[device-manager] ${conn ? "reconnecting changed" : "disconnecting removed/disabled"} connection: ${id}`);
      await this.stopProvider(id, entry.provider);
    }

    // Connect new/updated enabled connections.
    for (const conn of connections) {
      delete conn.cause;
      if (!conn.enabled) {
        // Disabled — ensure disconnected (already handled above if it was active).
        conn.connection = "disconnected";
        conn.message = null;
        continue;
      }

      if (!providerRegistry.hasDriver(conn.providerId)) {
        // Stub provider — report informational message, no connection attempt.
        const desc = providerRegistry.getDescriptor(conn.providerId);
        conn.connection = "disconnected";
        conn.message = `${desc?.label ?? conn.providerId}: driver arrives in a future update`;
        continue;
      }

      // Real driver, already connected with these settings.
      const existing = this.entries.get(conn.id);
      if (existing) {
        // Already connected; update name in case it changed.
        existing.connectionName = conn.name;
        conn.connection = existing.provider.getConnectionState();
        Object.assign(conn, failureFields(existing.provider.getConnectionFailure()));
        continue;
      }

      // New connection — create a fresh provider instance and connect.
      const provider = providerRegistry.createProvider(conn.providerId);
      if (!provider) {
        conn.connection = "error";
        conn.message = `Failed to create provider: ${conn.providerId}`;
        continue;
      }

      const connectionId = conn.id;
      const connectionName = conn.name;
      this.current.set(connectionId, provider);
      let droppedLate = false;
      const isCurrent = (): boolean => {
        if (this.current.get(connectionId) === provider) return true;
        if (!droppedLate) {
          droppedLate = true;
          console.warn(`[device-manager] ${scrub(connectionId)}: ignoring updates from a driver that was replaced or stopped`);
        }
        return false;
      };

      // Namespace channelIds before forwarding to StageController.
      provider.onStatus((status) => {
        if (!isCurrent()) return;
        const namespacedId = `${connectionId}::${status.channelId}`;
        stageController.applyDeviceStatus(namespacedId, { ...status, channelId: namespacedId });
      });

      // Forward async connection-state changes to WirelessManager.
      provider.onConnectionStateChange((newState, failure) => {
        if (!isCurrent()) return;
        // Keep the in-memory WirelessConnection list consistent.
        const liveConn = connections.find((c) => c.id === connectionId);
        if (liveConn) {
          liveConn.connection = newState;
          Object.assign(liveConn, failureFields(failure));
        }
        this.connectionStateListener?.(connectionId, newState, failure);
      });
      const connectedWith: ConnectedWith = { providerId: conn.providerId, config: { ...conn.config } };
      provider.onCertificate?.((event) => {
        if (isCurrent()) this.certificateListener?.(connectionId, event, connectedWith);
      });

      conn.connection = "connecting";
      conn.message = null;

      try {
        // The remembered certificate comes from the connection, after the
        // config: a `tlsPin` the form wrote into config never reaches the driver.
        await provider.connect({ ...conn.config, meterRateMs: this.meterRateMs, tlsPin: conn.tlsPin ?? null });
        this.entries.set(connectionId, { provider, connectionId, connectionName, ...connectedWith });
        conn.connection = provider.getConnectionState();
        Object.assign(conn, failureFields(provider.getConnectionFailure()));
        console.log(`[device-manager] connected: ${connectionId} (${conn.name})`);
      } catch (err) {
        const msg = errorMessage(err);
        console.error("[device-manager] connect error for:", connectionId, scrubCause(msg));
        // A connect can fail half-way, with a socket or a timer already open.
        // Stopped before the error is written, so its "disconnected" does not
        // replace it.
        const stopFailed = await this.stopProvider(connectionId, provider);
        conn.connection = "error";
        conn.message = `Connection failed: ${msg}${stopFailed ? `; stopping it also failed: ${stopFailed}` : ""}`;
      }
    }
  }

  /** Aggregate channels from all connected real-driver providers. */
  async listChannels(): Promise<DeviceChannel[]> {
    const results: DeviceChannel[] = [];
    for (const entry of this.entries.values()) {
      try {
        const channels = await entry.provider.listChannels();
        for (const ch of channels) {
          results.push({
            id: `${entry.connectionId}::${ch.id}`,
            label: `${entry.connectionName} — ${ch.label}`,
            // Carried through, not re-derived. A picker needs to know a charger
            // bay from a mic, and the provider is the only thing that does.
            deviceType: ch.deviceType,
          });
        }
      } catch (err) {
        console.error("[device-manager] listChannels error for:", entry.connectionId, scrubError(err));
      }
    }
    return results;
  }

  /** Summary connection state: "connected" if ANY entry is connected. */
  getConnectionState(): ConnectionState {
    if (this.entries.size === 0) return "disconnected";
    for (const entry of this.entries.values()) {
      if (entry.provider.getConnectionState() === "connected") return "connected";
    }
    return "disconnected";
  }

  private async disconnectAll(): Promise<void> {
    for (const [id, entry] of this.entries) await this.stopProvider(id, entry.provider);
  }

  /**
   * Disconnect a provider and forget it. Its own "disconnected" and offline
   * frames still count; anything after does not. Returns why the disconnect
   * failed, or null.
   */
  private async stopProvider(id: string, provider: DeviceProvider): Promise<string | null> {
    let failed: string | null = null;
    try {
      await provider.disconnect();
    } catch (err) {
      failed = errorMessage(err);
      console.error("[device-manager] disconnect error for:", id, scrubError(err));
    }
    if (this.entries.get(id)?.provider === provider) this.entries.delete(id);
    if (this.current.get(id) === provider) this.current.delete(id);
    return failed;
  }
}

export const deviceManager = new DeviceManager();
