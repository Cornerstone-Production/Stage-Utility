// Which streaming objects draw Resi's own devices, and the choices the inspector and Home's
// card menu both offer for them. PURE.

import type { ResiDevice } from "@main/types/resi";
import type { LayoutObjectConfig } from "@main/types/views";

export type ResiObjectConfig = Extract<LayoutObjectConfig, { type: "stream-status" | "home-streaming" }> & { platform: "resi" };

/** The `deviceId` of no device in particular, which is what an object without one means too. */
export const ANY_DEVICE = "any";

/** The one device an object names, or null for any. */
export const resiDeviceOf = (c: ResiObjectConfig): string | null => (c.deviceId && c.deviceId !== ANY_DEVICE ? c.deviceId : null);

export const isResiObject = (c: LayoutObjectConfig): c is ResiObjectConfig => (c.type === "stream-status" || c.type === "home-streaming") && c.platform === "resi";

/**
 * One device chosen, or Compact metrics. Any other streaming object draws the live
 * state alone and never opens "resi:devices", which has the server read every device.
 */
export function drawsResiDevices(c: LayoutObjectConfig): c is ResiObjectConfig {
  return isResiObject(c) && (resiDeviceOf(c) !== null || c.appearance === "compact");
}

/** Which of the streaming switches a Resi object draws. An encoder has a clock to show; a count of devices and a decoder have none. */
export function resiSwitches(c: ResiObjectConfig): { fill: boolean; elapsed: boolean } {
  const device = resiDeviceOf(c);
  const compact = c.appearance === "compact";
  return { fill: !compact, elapsed: device ? device.startsWith("encoder:") : !compact };
}

/** A device as an object stores it: an encoder and a decoder may share an id. */
export const resiDeviceKey = (d: Pick<ResiDevice, "kind" | "id">): string => `${d.kind}:${d.id}`;

export const DEVICE_NOT_WATCHED = "Device no longer watched";

const GROUP = { encoder: "Encoders", decoder: "Decoders" } as const;

/** Any, then each watched device by kind. One chosen before and watched no more is kept, and named as that once the devices are known. */
export function resiDeviceOptions(devices: readonly ResiDevice[] | null, chosen: string): { value: string; label: string; group?: string }[] {
  const options: ReturnType<typeof resiDeviceOptions> = [
    { value: ANY_DEVICE, label: "Any" },
    ...(devices ?? []).map((d) => ({ value: resiDeviceKey(d), label: [d.name, d.site].filter(Boolean).join(" \u00b7 "), group: GROUP[d.kind] })),
  ];
  if (!options.some((o) => o.value === chosen)) options.push({ value: chosen, label: devices ? DEVICE_NOT_WATCHED : "Waiting for Resi" });
  return options;
}

export const RESI_APPEARANCES = { status: "Status", compact: "Compact metrics" } as const satisfies Record<NonNullable<ResiObjectConfig["appearance"]>, string>;
