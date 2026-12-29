import type { ResiDevicesDTO } from "@main/types/resi";
import { invoke } from "../lib/api";
import { useIntegrations } from "./use-integration-states";
import { useStatusChannel, type StatusChannelResult } from "./use-status-channel";

const read = () => invoke<ResiDevicesDTO>("resi:getDevices");

/** Every watched encoder and decoder. Subscribing is what has the server read them from Resi, so only something that draws them may. */
export function useResiDevices(enabled = true): StatusChannelResult<ResiDevicesDTO> {
  return useStatusChannel<ResiDevicesDTO>(read, "resi:devices", enabled);
}

/**
 * The devices, and why there are none. "Not connected" alone does not say: it is also
 * what the server answers before it has asked Resi anything, and with Resi switched off.
 */
export function useResiAccount(): { value: ResiDevicesDTO | null; unreachable: boolean; off: boolean } {
  const { value, known } = useResiDevices();
  const { states, known: statesKnown } = useIntegrations();
  const resi = states.find((s) => s.id === "resi");
  const on = resi?.enabled === true;
  return {
    value,
    unreachable: on && known && !value?.connected && (!!value?.devices?.length || resi.connection === "error"),
    off: statesKnown && !on,
  };
}
