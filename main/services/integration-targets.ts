// Share targets so a form-seeded port such as OBS 4455 cannot look like a credential move, and restore can resolve addresses without the manager.

import type { CredentialTarget } from "./credential-target.js";
import type { IntegrationId } from "./integration-ids.js";

/** The ports a TCP or UDP socket can use. */
export const PORT_RANGE = { min: 1, max: 65535 } as const;

/** A saved number, stored as a number or as typed text. NaN when unset, blank or not a number: "4455abc" is not 4455. */
export function configNumber(raw: unknown): number {
  if (typeof raw === "number") return raw;
  if (typeof raw === "string" && /^\s*[-+]?\d+(\.\d+)?\s*$/.test(raw)) return Number(raw);
  return NaN;
}

/** {@link configNumber}, kept only when it is a positive number. */
export function positiveConfigNumber(raw: unknown): number | null {
  const n = configNumber(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** A saved port: a whole number from 1 to 65535, as a number or typed digits. Null otherwise. */
export function configPort(raw: unknown): number | null {
  const n = configNumber(raw);
  return Number.isInteger(n) && n >= PORT_RANGE.min && n <= PORT_RANGE.max ? n : null;
}

export function hostPortOf(
  cfg: Record<string, unknown>,
  defaultPort: number | null,
): { host: string | null; port: number | null } {
  const host = typeof cfg.host === "string" && cfg.host.trim() ? cfg.host.trim() : null;
  return { host, port: configPort(cfg.port) ?? (host ? defaultPort : null) };
}

/** obs-websocket's standard port. */
const OBS_DEFAULT_PORT = 4455;
/** Smaart's standard API port, the default when only a host is given. */
const SMAART_DEFAULT_PORT = 26000;

export const obsTarget = (cfg: Record<string, unknown>) => hostPortOf(cfg, OBS_DEFAULT_PORT);
export const smaartTarget = (cfg: Record<string, unknown>) => hostPortOf(cfg, SMAART_DEFAULT_PORT);
/** ProdCom has no conventional port, so a stored one is required. */
export const prodcomTarget = (cfg: Record<string, unknown>) => hostPortOf(cfg, null);
/** PVP has no default port, so a stored port is required. */
export const pvpTarget = (cfg: Record<string, unknown>) => ({ ...hostPortOf(cfg, null), https: cfg.https === "on" });

/** Keyed by IntegrationId to catch misspelled integration ids. */
const CREDENTIAL_TARGETS = new Map<IntegrationId, (cfg: Record<string, unknown>) => CredentialTarget>([
  ["obs", obsTarget],
  ["prodcom", prodcomTarget],
  ["pvp", (cfg) => {
    const t = pvpTarget(cfg);
    // Encrypted or not, so turning HTTPS off is a move: the token would
    // otherwise go to the same host in the clear. Turning it on is not.
    return { host: t.host, port: t.port, encrypted: t.https };
  }],
  ["smaart", smaartTarget],
]);

/** Where `id` sends its credential under `cfg`, or null when its credential (if
 *  it has one) goes to a fixed service. */
export function credentialTargetFor(id: string, cfg: Record<string, unknown> | undefined): CredentialTarget | null {
  const target = CREDENTIAL_TARGETS.get(id as IntegrationId);
  return target ? target(cfg ?? {}) : null;
}

/** The integrations {@link credentialTargetFor} answers for, sorted. */
export function credentialTargetIds(): string[] {
  return [...CREDENTIAL_TARGETS.keys()].sort();
}
