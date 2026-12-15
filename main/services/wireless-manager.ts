// WirelessManager — manages multiple wireless connections (config + runtime).
// Config persisted via wirelessStore; runtime fields (connection/message) are
// in-memory only. Broadcasts "wireless:connections-changed" on every mutation.

import { randomUUID } from "crypto";

import { scrub, scrubCause } from "./scrub.js";
import { errorMessage } from "./errors.js";
import { SavedList } from "./saved-list.js";
import { newTargetName, requireTarget } from "./target-list.js";

import type { CertificateEvent, Failure, TlsPin, WirelessConnection, WirelessConnectionView } from "../types/devices.js";
import type { ConnectedWith } from "./device-manager.js";
import { pinFromStored, toStoredPin } from "../providers/wireless/tls-certificate.js";
import type { ConnectionState, IntegrationDescriptor } from "../types/integrations.js";
import { providerRegistry } from "../providers/registry.js";
import { broadcast } from "./broadcaster.js";
import { deviceManager, failureFields } from "./device-manager.js";
import { secretsStore } from "./secrets.js";
import { settingsStore } from "./settings-store.js";
import { METER_RATE_MS, clampMeterRate } from "./settings-rules.js";
import {
  allCredentialKeys,
  foldSecrets,
  pinsCertificate,
  publicConfig,
  splitConfig,
  wirelessCredentialTarget,
  wirelessSecretSlot,
  withSecrets,
} from "./wireless-credentials.js";
import { credentialTargetMoved, describeTarget } from "./credential-target.js";
import { hasSecretValue, isTypedSecret } from "./mask.js";
import { wirelessStore } from "./wireless-store.js";
import { isRecord } from "../types/is-record.js";

/**
 * Each connection's credential slot as `list` has it, and an empty one, which
 * clears the slot, for each connection in `dropped` that `list` no longer has.
 */
function secretSlots(
  list: readonly WirelessConnection[],
  dropped: readonly WirelessConnection[],
): Record<string, Record<string, string>> {
  const slots: Record<string, Record<string, string>> = {};
  for (const c of dropped) slots[wirelessSecretSlot(c.id)] = {};
  for (const c of list) slots[wirelessSecretSlot(c.id)] = splitConfig(c.config).secret;
  return slots;
}

class WirelessManager {
  // In-memory list of connections including runtime fields.
  private connections: WirelessConnection[] = [];
  /** Every change to `connections` after init goes through here: see saved-list.ts.
   *  Nothing here is withdrawn ahead of its save: a wireless connection only reads
   *  meters, so a removal that waits for its save keeps no device under command. */
  private readonly saved = new SavedList<WirelessConnection>({
    tag: "wireless",
    noun: "wireless connection",
    read: () => this.connections,
    // The runtime fields are the driver's, not the edit's. reconcile(), run after an
    // operator's edit, sets every row's; a certificate save runs no reconcile, so a
    // state or certificate change reported while its save was out is carried over.
    write: (list) => {
      const live = new Map(this.connections.map((c) => [c.id, c]));
      this.connections = list.map((c) => {
        const was = live.get(c.id);
        if (!was) return c;
        const { connection, message, cause, certificateChange } = was;
        return { ...c, connection, message, ...(cause !== undefined ? { cause } : {}), ...(certificateChange !== undefined ? { certificateChange } : {}) };
      });
    },
    save: (next, current) => this.persist(next, current),
  });
  // Global metering/polling interval (ms) applied to all wireless gear.
  private meterRateMs = 1000;
  /** A remembered certificate's save while it is out, by connection: a trust
   *  answers only once the certificate it trusted is on disk, and says so when
   *  that save failed, which waiting on the edit queue alone would not tell it. */
  private readonly pinSaves = new Map<string, Promise<void>>();
  /** Holds taken by restores landing: while any is, no certificate is saved. */
  private pinSavesHeld = 0;

  // ── Init ──────────────────────────────────────────────────────────────

  async init(): Promise<void> {
    console.log("[wireless] init");
    const settings = await settingsStore.load();
    // Not written back: the operator's saved value stays until they set one.
    const saved = settings.wirelessMeterRateMs;
    this.meterRateMs = typeof saved === "number" && Number.isFinite(saved) ? clampMeterRate(saved) : 1000;
    if (saved !== undefined && saved !== this.meterRateMs) {
      if (typeof saved === "number" && Number.isFinite(saved)) {
        console.warn(
          `[wireless] the saved meter rate of ${scrub(saved)} ms is outside ${scrub(METER_RATE_MS.min)}..${scrub(METER_RATE_MS.max)} ms; ` +
            `running at ${scrub(this.meterRateMs)} ms until it is set again`,
        );
      } else {
        console.warn(`[wireless] the saved meter rate ${scrub(JSON.stringify(saved) ?? String(saved))} is not a number; using ${scrub(this.meterRateMs)} ms`);
      }
    }
    deviceManager.setMeterRate(this.meterRateMs);

    // An entry that is not a connection (a hand edit) is left out, and said once:
    // destructuring a null one made every boot exit.
    const stored = await wirelessStore.load();
    const configs = stored.filter((c) => isRecord(c));
    if (configs.length !== stored.length) {
      console.warn(`[wireless] wireless-connections.json holds ${scrub(stored.length - configs.length)} entry(s) that are not connections; they are left out, and the next save of the connections drops them`);
    }

    // Hydrate with default runtime fields, and fold each connection's credentials
    // back in from the encrypted store — the drivers need the real password, only
    // the persisted file and the API surface go without it.
    this.connections = await Promise.all(
      configs.map(async ({ tlsPin: stored, ...cfg }) => {
        // Fingerprints are worked out from the certificate, never read from the file.
        const readable = pinFromStored(stored);
        const tlsPin = readable ?? (stored !== undefined ? { unreadable: stored } : undefined);
        if (tlsPin && !readable) console.warn(`[spectera] ${scrub(cfg.name)}: its remembered certificate cannot be read; nothing is sent to it until one is trusted`);
        return {
          ...cfg,
          ...(tlsPin ? { tlsPin } : {}),
          config: withSecrets(cfg.config, await secretsStore.getSecrets(wirelessSecretSlot(cfg.id))),
          connection: "disconnected" as const,
          message: null,
        };
      }),
    );

    // One-time migration for a box upgrading from when passwords lived in
    // wireless-connections.json. Without this the cleartext stays in that file —
    // and therefore in every config snapshot — until someone happens to edit the
    // connection. persist() moves it into the encrypted store and rewrites the
    // file without it.
    //
    // Filtered on the UNION of every provider's credential keys, not this
    // connection's provider. Only Spectera declares a password, so keying off the
    // current provider skipped exactly the rows the provider-switch leak created:
    // a configured Spectera switched to another provider left cleartext under a
    // providerId with no password field. Those would have stayed in the file
    // permanently, with the API masking them so nothing ever revealed it.
    const legacy = configs.filter((cfg) => allCredentialKeys().some((k) => cfg.config[k]));
    if (legacy.length > 0) {
      console.log(`[wireless] migrating ${scrub(legacy.length)} stored credential(s) out of wireless-connections.json`);
      await this.persist(this.connections);
    }

    // Apply all connections (connects enabled real-driver ones, sets stub messages).
    await this.reconcile();

    // Wire async state-change notifications from the device layer.
    deviceManager.setConnectionStateListener((connId, state, failure) => {
      this.patchRuntimeState(connId, state, failure);
      this.broadcast();
    });
    deviceManager.setCertificateListener((connId, event, from) => void this.onCertificate(connId, event, from));

    console.log(`[wireless] init complete — ${scrub(this.connections.length)} connection(s), meterRate=${scrub(this.meterRateMs)}ms`);
  }

  // ── Metering interval ───────────────────────────────────────────────────

  getMeterRate(): number {
    return this.meterRateMs;
  }

  async setMeterRate(ms: number): Promise<{ ms: number }> {
    const next = clampMeterRate(ms);
    console.log(`[wireless] setMeterRate → ${scrub(next)}ms`);
    await settingsStore.patch({ wirelessMeterRateMs: next });
    // After the save, so a failed one leaves the rate the disk has. Saves to the
    // store settle in the order they were made, so overlapping calls end on the last.
    this.meterRateMs = next;
    deviceManager.setMeterRate(next);
    // Reconnect all gear so the new metering interval takes effect immediately.
    await this.saved.run(async () => {
      await deviceManager.stop();
      await deviceManager.applyConnections(this.connections);
    });
    this.broadcast();
    return { ms: next };
  }

  /** Re-apply connections without reloading from disk (use after master toggle). */
  async reapply(): Promise<void> {
    console.log("[wireless] reapply");
    await this.reconcile();
  }

  // ── Public API ─────────────────────────────────────────────────────────

  listProviders(): IntegrationDescriptor[] {
    return providerRegistry.getDescriptors();
  }

  /**
   * The connections as a client may see them — credentials masked.
   *
   * This is the API and SSE surface (GET /api/wireless/connections and every
   * wireless:connections-changed broadcast), so the real password must not be in
   * it. The UI used to mask on arrival, which meant the cleartext had already
   * crossed the LAN to get there.
   */
  listConnections(): WirelessConnectionView[] {
    // The remembered certificate goes out as its fingerprint and date only: the
    // panel needs nothing else of it.
    return this.connections.map(({ tlsPin, ...c }) => ({
      ...c,
      config: publicConfig(c.providerId, c.config),
      ...(pinsCertificate(c.providerId) ? { certificate: tlsPin && !("unreadable" in tlsPin) ? { sha256: tlsPin.certSha256, trustedAt: tlsPin.trustedAt } : null } : {}),
    }));
  }

  async addConnection(params: { name?: string; providerId?: string }): Promise<WirelessConnectionView[]> {
    await this.saved.edit((list) => {
      const conn: WirelessConnection = {
        id: randomUUID(),
        name: newTargetName(params.name, "Connection", list),
        providerId: params.providerId ?? "none",
        enabled: false,
        connection: "disconnected",
        message: null,
        config: {},
      };
      console.log(`[wireless] addConnection — ${scrub(conn.id)} (${scrub(conn.name)}, provider=${scrub(conn.providerId)})`);
      return [...list, conn];
    });
    await this.reconcile();
    this.broadcast();
    return this.listConnections();
  }

  async updateConnection(params: {
    id: string;
    patch: Partial<Pick<WirelessConnection, "name" | "providerId" | "enabled" | "config">>;
  }): Promise<WirelessConnectionView[]> {
    const patch = params.patch;
    // Credential lines are written once the save has succeeded: until then
    // nothing was cleared.
    const clearedLines: { level: "log" | "warn"; line: string }[] = [];
    await this.saved.edit(async (list) => {
      const current = requireTarget(list, params.id, "Wireless");
      // A copy, changed and saved, then put in memory: until the save lands the
      // connection in memory is the one the disk has.
      const conn: WirelessConnection = { ...current, config: { ...current.config } };
      // Where its credential goes now, before the patch moves anything.
      const targetBefore = wirelessCredentialTarget(conn.providerId, conn.config);

      if (patch.name !== undefined) conn.name = patch.name.trim() || conn.name;
      if (patch.providerId !== undefined) conn.providerId = patch.providerId;
      if (patch.enabled !== undefined) conn.enabled = patch.enabled;
      if (patch.config !== undefined) {
        // The form posts back the mask it was shown, so a patch that only changes
        // the IP still carries "••••" in the password field. Merging that verbatim
        // would hand the driver the mask as its password. foldSecrets resolves it
        // against what is stored: mask keeps, "" clears, anything else replaces.
        const stored = await secretsStore.getSecrets(wirelessSecretSlot(conn.id));
        const fold = foldSecrets(conn.providerId, patch.config, stored);
        const merged = fold.next;
        if (fold.cleared.length > 0) {
          clearedLines.push({ level: "log", line: `[wireless] cleared the stored ${scrub(fold.cleared.join(", "))} on ${scrub(conn.name)}` });
        }
        // Key names and types, never values: these are credential slots.
        for (const { key, type } of fold.ignored) {
          console.warn(
            `[wireless] ignoring a non-string credential on ${scrub(conn.name)}: ${scrub(key)} arrived as ${scrub(type)}. ` +
              "The stored value is unchanged.",
          );
        }
        // Rebuild from the credential-free parts of BOTH, then add back only what
        // foldSecrets kept. Spreading the patch over conn.config cannot clear a
        // credential — an object that merely lacks the key does not delete it — so
        // clearing a password left the old one live in memory: the API kept
        // reporting it as set and the driver kept authenticating with it.
        conn.config = withSecrets(
          {
            ...splitConfig(conn.config).safe,
            ...splitConfig(patch.config).safe,
          },
          merged,
        );
      }

      // A credential goes only where it was entered for. The panel posts an
      // unchanged password back as the mask, which keeps it, so a patch that
      // moved the base station's address (or the provider) would otherwise hand
      // the stored password to whatever answers at the new one. A password this
      // patch supplies is the operator's, for the new address, and stays.
      const targetAfter = wirelessCredentialTarget(conn.providerId, conn.config);
      if (credentialTargetMoved(targetBefore, targetAfter)) {
        const dropped = allCredentialKeys().filter((k) => hasSecretValue(conn.config[k]) && !isTypedSecret(patch.config?.[k]));
        for (const key of dropped) delete conn.config[key];
        if (dropped.length > 0) {
          clearedLines.push({
            level: "warn",
            line:
              `[wireless] cleared the stored ${scrub(dropped.join(", "))} on ${scrub(conn.name)}: its address changed ` +
              `from ${scrub(describeTarget(targetBefore))} to ${scrub(describeTarget(targetAfter))}, and it is never sent ` +
              "to an address it was not entered for. Enter it again if the new one needs it.",
          });
        }
        // The certificate was the old address's too: the next connection
        // remembers whatever the new one presents.
        // A change it was showing ends when the old driver disconnects.
        if (conn.tlsPin) clearedLines.push({ level: "warn", line: `[spectera] ${scrub(conn.name)}: address or provider changed; remembered certificate forgotten` });
        delete conn.tlsPin;
      }

      // The keys come off the request body, so a key holding a newline would
      // otherwise write a second, forged line to /log.
      console.log(`[wireless] updateConnection — ${scrub(conn.id)} patch keys: ${scrub(Object.keys(patch).join(", "))}`);
      return list.map((c) => (c.id === conn.id ? conn : c));
    });
    for (const { level, line } of clearedLines) console[level](line);
    await this.reconcile();
    this.broadcast();
    return this.listConnections();
  }

  async removeConnection(params: { id: string }): Promise<WirelessConnectionView[]> {
    await this.saved.edit((list) => {
      requireTarget(list, params.id, "Wireless");
      console.log(`[wireless] removeConnection — ${scrub(params.id)}`);
      return list.filter((c) => c.id !== params.id);
    });
    // The reconcile disconnects the removed entry.
    await this.reconcile();
    this.broadcast();
    return this.listConnections();
  }

  async testConnection(params: { id: string }): Promise<{ ok: boolean; message?: string }> {
    const conn = requireTarget(this.connections, params.id, "Wireless");

    if (conn.providerId === "none") {
      return { ok: true, message: "No hardware driver — placeholder connection" };
    }

    if (!providerRegistry.hasDriver(conn.providerId)) {
      const desc = providerRegistry.getDescriptor(conn.providerId);
      return {
        ok: false,
        message: `${desc?.label ?? conn.providerId}: driver arrives in a future update`,
      };
    }

    // Real driver — report current connection state.
    return {
      ok: true,
      message: `Provider available (state: ${conn.connection ?? "unknown"})`,
    };
  }

  /**
   * The operator trusts the certificate a Spectera connection presents now in
   * place of its remembered one: `sha256` is the fingerprint they were shown.
   * The driver reads it again and trusts it only if it is still that one; it
   * reports the new pin through onCertificate, which saves it.
   */
  async trustCertificate(params: { id: string; sha256: string }): Promise<{ ok: true } | { ok: false; reason: string }> {
    const conn = requireTarget(this.connections, params.id, "Wireless");
    if (!pinsCertificate(conn.providerId)) return { ok: false, reason: `${conn.name} does not remember a certificate.` };
    const outcome = await deviceManager.trustCertificate(conn.id, params.sha256);
    if (!outcome.ok) return outcome;
    try {
      await this.pinSaves.get(conn.id);
    } catch (err) {
      return { ok: false, reason: `The new certificate is in use, but it could not be saved, so a restart would ask again: ${errorMessage(err)}` };
    }
    return outcome;
  }

  // ── Helpers ───────────────────────────────────────────────────────────

  /**
   * Hold every certificate save while a config restore lands, once any save in
   * flight has finished. Returns the release. A save writes the whole wireless
   * list and its credentials, so one landing between the restore's clearing and
   * its write would put a cleared password back, or the old list over the
   * restored one. The restore restarts the server, which reads what it wrote.
   */
  async holdPinSaves(): Promise<() => void> {
    this.pinSavesHeld++;
    try {
      // Queued behind every edit in flight, and saves nothing itself.
      await this.saved.edit((list) => list);
    } catch (err) {
      this.pinSavesHeld--;
      throw err;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.pinSavesHeld--;
    };
  }

  /** A driver remembered a certificate, or saw one for another key in its place. */
  private async onCertificate(connId: string, event: CertificateEvent, from: ConnectedWith): Promise<void> {
    if ("pin" in event) return this.savePin(connId, event.pin, from);
    // A change is runtime only: shown, never saved.
    const conn = this.connections.find((c) => c.id === connId);
    if (!conn) return;
    conn.certificateChange = event.change;
    this.broadcast();
  }

  /** Save a certificate the driver remembered, without reconnecting it, and tell the panel. */
  private async savePin(connId: string, pin: TlsPin, from: ConnectedWith): Promise<void> {
    // Read at the address the driver was connected to. A move saved since (this
    // edit waits behind it) means it is that address's, not the connection's.
    const readAt = wirelessCredentialTarget(from.providerId, from.config);
    const saving = this.pinSavesHeld > 0 ? Promise.reject(new Error("a config restore is landing")) : this.saved.edit((list) =>
      list.map((c) => {
        if (c.id !== connId) return c;
        if (!credentialTargetMoved(readAt, wirelessCredentialTarget(c.providerId, c.config))) return { ...c, tlsPin: pin };
        console.warn(`[spectera] ${scrub(c.name)}: a certificate read at ${scrub(describeTarget(readAt))} arrived after the address changed; not remembered`);
        return c;
      }),
    );
    this.pinSaves.set(connId, saving);
    try {
      await saving;
      this.broadcast();
    } catch (err) {
      // The driver goes on requiring it; a restart, reading the file without
      // it, would remember whatever is presented then. A trust waiting on this
      // save reports it too (trustCertificate).
      const name = this.connections.find((c) => c.id === connId)?.name ?? connId;
      console.error(`[spectera] ${scrub(name)}: the remembered certificate could not be saved: ${scrubCause(errorMessage(err))}`);
    } finally {
      if (this.pinSaves.get(connId) === saving) this.pinSaves.delete(connId);
    }
  }

  /** Update a single connection's runtime state without reloading from disk. */
  private patchRuntimeState(connId: string, state: ConnectionState, failure: Failure | null): void {
    const conn = this.connections.find((c) => c.id === connId);
    if (!conn) return;
    conn.connection = state;
    Object.assign(conn, failureFields(failure));
  }

  /**
   * Bring the running drivers in line with the list, in turn with its edits: a
   * reconcile awaits each connect before recording the driver, so two at once
   * would both start one. Every edit waits behind it too, so a driver's connect
   * must return without waiting on the device.
   */
  private reconcile(): Promise<void> {
    return this.saved.run(() => deviceManager.applyConnections(this.connections));
  }

  /**
   * Write `next` whole: its credentials to the encrypted store, the rest to
   * wireless-connections.json. `current` is the list in memory it replaces, so a
   * connection it drops has its credential cleared in the same write: otherwise
   * the password of a connection the operator deleted would outlive it in
   * secrets.bin.
   *
   * Two files, so the second can fail after the first landed. Then the
   * credentials are put back as `current` has them, so the file and secrets.bin
   * still describe one list: a password saved for an address the file never took
   * would be sent to the old one on the next start.
   */
  private async persist(next: readonly WirelessConnection[], current?: readonly WirelessConnection[]): Promise<void> {
    // Credentials never reach wireless-connections.json — that file is in
    // CONFIG_FILES, so anything left in it lands in every config snapshot the
    // operator downloads, which the snapshot promises does not happen.
    // Write exactly what is in memory — do NOT merge against what is stored.
    // Merging is the patch boundary's job (updateConnection), where "absent"
    // correctly means "unchanged". Here absent means the operator cleared it, and
    // merging resurrected the old password from the store on every save.
    //
    // Collected and written ONCE. Calling setSecrets per connection re-encrypted
    // and rewrote the entire secrets blob — which also holds every integration
    // credential — once per connection, on the request path and on boot.
    await secretsStore.setManySecrets(secretSlots(next, current ?? []));
    try {
      await wirelessStore.save(
        next.map(({ id, name, providerId, enabled, config, tlsPin }) => ({
          id,
          name,
          providerId,
          enabled,
          config: splitConfig(config).safe,
          // The certificate and when it was trusted; its fingerprints are worked out on load.
          ...(tlsPin ? { tlsPin: "unreadable" in tlsPin ? tlsPin.unreadable : toStoredPin(tlsPin) } : {}),
        })),
      );
    } catch (err) {
      // Nothing to put back at init: the migration only moves what the file still holds.
      if (!current) throw err;
      const undo = await secretsStore.setManySecrets(secretSlots(current, next)).then(
        () => null,
        (undoErr: unknown) => undoErr,
      );
      if (undo === null) throw err;
      console.error(
        `[wireless] the connections were not saved, and the credentials saved with them could not be put back, ` +
          `so secrets.bin may hold a password for a change the connections file does not have: ${scrubCause(errorMessage(undo))}`,
      );
      throw new Error(`${errorMessage(err)} (and the credentials saved with it could not be put back: ${errorMessage(undo)})`, {
        cause: err,
      });
    }
  }

  private broadcast(): void {
    broadcast("wireless:connections-changed", this.listConnections());
  }
}

export const wirelessManager = new WirelessManager();
