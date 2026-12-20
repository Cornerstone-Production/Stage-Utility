// The coverage test requires automation triggers for each new integration id.

export const INTEGRATION_IDS = [
  "companion",
  "obs",
  "osc",
  "planning-center",
  "prodcom",
  "propresenter",
  "pvp",
  "reaper",
  "resi",
  "ross-tsl",
  "rosstalk",
  "scores",
  "sensource",
  "smaart",
  "video",
  "youtube",
  "wireless",
] as const;

export type IntegrationId = (typeof INTEGRATION_IDS)[number];

/** Companion and inbound RossTalk listen, OSC sends statelessly, and Planning Center and wireless differ between setConfig and setEnabled. */
export const CONNECTION_MANAGED_IDS = [
  "obs",
  "prodcom",
  "propresenter",
  "pvp",
  "reaper",
  "resi",
  "ross-tsl",
  "scores",
  "sensource",
  "smaart",
  "video",
  "youtube",
] as const;

export type ConnectionManagedId = (typeof CONNECTION_MANAGED_IDS)[number];
