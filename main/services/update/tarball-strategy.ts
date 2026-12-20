// Fetch the installer at update time so the newest installer performs the upgrade.

import { GITHUB_RAW } from "../github-repo.js";
import type { InstallKind } from "./install-kind.js";
import type { ApplyOptions, SpawnPlan, UpdateStrategy } from "./strategy.js";

/** Fetch the installer from the selected track's branch. */
export function installerUrl(track: string, platform: NodeJS.Platform): string {
  const branch = track === "beta" ? "beta" : "main";
  const file = platform === "win32" ? "install.ps1" : "install.sh";
  return `${GITHUB_RAW}/${branch}/${file}`;
}

export class TarballStrategy implements UpdateStrategy {
  readonly kind: InstallKind = "tarball";

  constructor(private readonly platform: NodeJS.Platform) {}

  canApply(): { ok: true } | { ok: false; reason: string } {
    return { ok: true };
  }

  plan(o: ApplyOptions): SpawnPlan {
    const env = {
      ...o.env,
      STAGE_TRACK: o.track,
      // Swap mode keeps the server serving and avoids stopping its systemd unit.
      STAGE_UPDATE_MODE: "swap",
      ...(o.version ? { STAGE_VERSION: o.version } : {}),
    };

    // Run outside the install root because the installer replaces it.
    if (this.platform === "win32") {
      return {
        command: "powershell.exe",
        args: [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          `irm ${installerUrl(o.track, "win32")} | iex`,
        ],
        env,
        cwd: "C:\\",
      };
    }
    return {
      command: "bash",
      args: ["-c", `curl -fsSL ${installerUrl(o.track, this.platform)} | bash`],
      env,
      cwd: "/",
    };
  }
}
