/** A device's "HH:MM:SS.mmm" timecode as milliseconds, or null when it is not one. The fraction is optional, and read to the millisecond. */
export function timecodeToMs(v: unknown): number | null {
  if (typeof v !== "string") return null;
  const m = /^(\d{1,9}):([0-5]\d):([0-5]\d)(?:\.(\d{1,9}))?$/.exec(v.trim());
  if (!m) return null;
  return ((Number(m[1]) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 + Number((m[4] ?? "0").slice(0, 3).padEnd(3, "0"));
}
