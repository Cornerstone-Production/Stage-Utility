// meter-rate-range.ts — the wireless meter rate's range, alone in a file with no
// Node imports so the settings panel can read the same bound the server keeps.
// settings-rules.ts re-exports it for the setter, the route and the restore check.

/**
 * The wireless metering interval's range. Under 100 ms is a busy loop that
 * floods the LAN with polls; over a minute, a pack going flat or out of range is
 * not seen for too long. Shure documents METER_RATE as five
 * digits, 100 to 99999 ms, for its MXA and SLX-D lines; the ceiling sits inside
 * that (unchecked against ULX-D, Axient and PSM, which take the same command).
 */
export const METER_RATE_MS = { min: 100, max: 60_000 } as const;
