import { sourceOptions } from "../app/recording-status";
import { ANY_DEVICE, RESI_APPEARANCES, resiDeviceOptions, type ResiObjectConfig } from "../main/resi-object-config";
import { useResiDevices } from "../main/use-resi-devices";
import { RowSelect } from "./inspector-rows";

/** Which Resi device a streaming object shows, and how. Mounted for platform Resi only, since it has the devices read. */
export function ResiDeviceRows({ config, onConfig }: { config: ResiObjectConfig; onConfig: (c: ResiObjectConfig) => void }) {
  const { value } = useResiDevices();
  const device = config.deviceId ?? ANY_DEVICE;
  return (
    <>
      <RowSelect label="Device" value={device} options={resiDeviceOptions(value?.devices ?? null, device)} onChange={(deviceId) => onConfig({ ...config, deviceId })} />
      <RowSelect
        label="Appearance"
        value={config.appearance ?? "status"}
        options={sourceOptions(RESI_APPEARANCES, "")}
        onChange={(v) => onConfig({ ...config, appearance: v as ResiObjectConfig["appearance"] })}
      />
    </>
  );
}
