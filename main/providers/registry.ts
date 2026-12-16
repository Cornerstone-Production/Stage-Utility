// ProviderRegistry — registers DeviceProvider implementations and exposes
// their descriptors to the UI (via IntegrationManager / wireless handler).
//
// The descriptors here are the ONLY form schema for wireless gear: the panel
// draws its fields from them and wireless-credentials.ts finds the password
// fields in them. The drivers used to declare a second copy each, which nothing
// read and which had drifted (the charger's said "Number of Bays", the form
// said "Number of Channels"); a driver carries no schema now.

import type { DeviceProvider } from "../types/devices.js";
import type { ConfigField, IntegrationDescriptor } from "../types/integrations.js";
import { NoneProvider } from "./wireless/none-provider.js";
import { SennheiserEwG4 } from "./wireless/sennheiser-ewg4.js";
import { SennheiserEwDx } from "./wireless/sennheiser-ewdx.js";
import { SennheiserSpectera } from "./wireless/sennheiser-spectera.js";
import { ShureAxient } from "./wireless/shure-axient.js";
import { ShureCharger } from "./wireless/shure-charger.js";
import { ShurePsm } from "./wireless/shure-psm.js";
import { ShureUlxd } from "./wireless/shure-ulxd.js";

// The address fields every Shure provider asks for.
function shureAddress(hostPlaceholder = "192.168.1.100"): ConfigField[] {
  return [
    { key: "host", label: "Device IP / Hostname", type: "text", placeholder: hostPlaceholder },
    { key: "port", label: "TCP Port", type: "number", placeholder: "2202" },
  ];
}

// Common host/port/channels fields shared across Shure receivers.
function shureFields(channelsPlaceholder: string): ConfigField[] {
  return [
    ...shureAddress(),
    { key: "channels", label: "Number of Channels", type: "number", placeholder: channelsPlaceholder },
  ];
}

interface Entry {
  descriptor: IntegrationDescriptor;
  make: () => DeviceProvider;
}

// One entry per provider id, in the order the UI dropdown shows them.
//
// Every descriptor carries docs: "wireless". These are receiver MODELS rather than
// integrations of their own, and docs/integrations/wireless.md is the page that
// covers all of them: there is no per-model page to point at.
function entry(
  id: string,
  label: string,
  configSchema: ConfigField[],
  make: () => DeviceProvider,
  description?: string,
): [string, Entry] {
  const descriptor: IntegrationDescriptor = { id, kind: "wireless", label, docs: "wireless", ...(description ? { description } : {}), configSchema };
  return [id, { descriptor, make }];
}

const PROVIDERS = new Map<string, Entry>([
  entry("none", "None", [], () => new NoneProvider()),
  entry("shure-axient", "Shure Axient Digital", shureFields("4"), () => new ShureAxient()),
  entry("shure-psm", "Shure PSM (In-Ear)", shureFields("2"), () => new ShurePsm()),
  entry("shure-ulxd", "Shure ULX-D", shureFields("4"), () => new ShureUlxd()),
  entry(
    "shure-charger",
    "Shure SBC Charger",
    [
      ...shureAddress("192.168.1.110"),
      {
        key: "channels",
        label: "Number of Bays",
        type: "number",
        // The driver's own default (ShureCharger.defaultChannels).
        placeholder: "8",
        help: "One SBC220 has 2 bays, and up to four can be linked behind one IP, reporting bays 1-8. Set this to 2 x the number of linked units. Bays past this number still appear once the charger reports them.",
      },
    ],
    () => new ShureCharger(),
  ),
  entry(
    "sennheiser-ewg4",
    "Sennheiser ewG4 (SSC)",
    [
      { key: "host", label: "Device IP / Hostname", type: "text", placeholder: "192.168.1.120" },
      { key: "port", label: "SSC Port", type: "number", placeholder: "45" },
      { key: "channels", label: "Number of Channels", type: "number", placeholder: "2" },
    ],
    () => new SennheiserEwG4(),
    "Reads RF and battery telemetry from ewG4 receivers over Sennheiser SSC (Sound Control), UDP port 45. Best-effort and hardware-unverified — validate against your gear, and set SENNHEISER_DEBUG=1 to log raw frames if values read blank.",
  ),
  entry(
    "sennheiser-ewdx",
    "Sennheiser EW-DX",
    [
      { key: "host", label: "Device IP / Hostname", type: "text", placeholder: "192.168.1.120" },
      {
        key: "model",
        label: "Model",
        type: "select",
        options: [
          { value: "EM4", label: "EW-DX EM4 (4 channels)" },
          { value: "EM2", label: "EW-DX EM2 (2 channels)" },
          { value: "CHG70N", label: "CHG 70N charger (2 bays)" },
        ],
      },
    ],
    () => new SennheiserEwDx(),
    "Reads RF and battery telemetry from an EW-DX receiver (EM2/EM4) or CHG 70N charger over Sennheiser SSC, UDP port 45. The model you pick sets how many channels or charging bays appear and how telemetry is read.",
  ),
  entry(
    "sennheiser-spectera",
    "Sennheiser Spectera",
    [
      { key: "host", label: "Base Station IP / Hostname", type: "text", placeholder: "192.168.1.130" },
      { key: "port", label: "HTTPS Port", type: "number", placeholder: "443" },
      { key: "password", label: "API Password", type: "password" },
    ],
    () => new SennheiserSpectera(),
    "Reads telemetry from a Spectera Base Station over SSCv2, HTTPS on port 443. Set an API password on the base station first (WebUI / LinkDesk) — the API stays disabled until one exists — and enter it below. The username is fixed at controlSennheiser.",
  ),
]);

export class ProviderRegistry {
  getDescriptors(): IntegrationDescriptor[] {
    return Array.from(PROVIDERS.values(), (e) => e.descriptor);
  }

  getDescriptor(id: string): IntegrationDescriptor | null {
    return PROVIDERS.get(id)?.descriptor ?? null;
  }

  /** A NEW provider instance, or null for an unknown id. The caller owns its lifecycle. */
  createProvider(id: string): DeviceProvider | null {
    return PROVIDERS.get(id)?.make() ?? null;
  }

  /** True when the provider has a real driver. */
  hasDriver(id: string): boolean {
    return PROVIDERS.has(id);
  }
}

export const providerRegistry = new ProviderRegistry();
