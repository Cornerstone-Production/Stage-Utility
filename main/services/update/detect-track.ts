// An unknown track has no fallback to "main".

import type { InstallKind } from "./install-kind.js";
import { FORMULA } from "./homebrew-strategy.js";

/** Where a reported track came from, so the UI need not pretend they are equal. */
export type TrackSource = "git" | "formula" | "recorded" | "version" | "unknown";

export type DetectedTrack = { track: string | null; source: TrackSource };

const UNKNOWN: DetectedTrack = { track: null, source: "unknown" };

/** Match the formula as a whole path segment. */
function fromFormula(appRoot: string): DetectedTrack {
  const segments = appRoot.split(/[\\/]+/);
  if (segments.includes(FORMULA.beta)) return { track: "beta", source: "formula" };
  if (segments.includes(FORMULA.main)) return { track: "main", source: "formula" };
  return UNKNOWN;
}

function fromVersion(version: string): DetectedTrack {
  const v = version.trim();
  if (!v || v === "0.0.0") return UNKNOWN;
  return { track: v.includes("-") ? "beta" : "main", source: "version" };
}

/** The recorded track wins because version inference flips to main after a stable release. */
function fromRecord(recorded: string | null): DetectedTrack {
  const r = recorded?.trim();
  return r === "main" || r === "beta" ? { track: r, source: "recorded" } : UNKNOWN;
}

/** Trust gitBranch only for git installs. */
export function detectTrack(o: {
  kind: InstallKind;
  appRoot: string;
  version: string;
  gitBranch: string | null;
  /** Contents of the updater's track record in the data dir, or null. */
  recorded?: string | null;
}): DetectedTrack {
  if (o.kind === "git") {
    return o.gitBranch ? { track: o.gitBranch, source: "git" } : UNKNOWN;
  }
  if (o.kind === "homebrew") {
    const byFormula = fromFormula(o.appRoot);
    return byFormula.track ? byFormula : orVersion(fromRecord(o.recorded ?? null), o.version);
  }
  if (o.kind === "tarball") return orVersion(fromRecord(o.recorded ?? null), o.version);
  return UNKNOWN;
}

function orVersion(first: DetectedTrack, version: string): DetectedTrack {
  return first.track ? first : fromVersion(version);
}
