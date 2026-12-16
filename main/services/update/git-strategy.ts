// Every slow step runs while the server is serving. The kill comes last.

import * as fs from "node:fs";
import * as path from "node:path";

import type { InstallKind } from "./install-kind.js";
import type { ApplyOptions, SpawnPlan, UpdateStrategy } from "./strategy.js";

export class GitStrategy implements UpdateStrategy {
  readonly kind: InstallKind = "git";

  constructor(
    private readonly appRoot: string,
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly exists: (p: string) => boolean = fs.existsSync,
  ) {}

  private script(): string {
    const name = this.platform === "win32" ? "update.ps1" : "update.sh";
    return path.join(this.appRoot, "scripts", name);
  }

  canApply(): { ok: true } | { ok: false; reason: string } {
    if (!this.exists(this.script())) {
      return { ok: false, reason: `No update script at ${this.script()}.` };
    }
    if (!this.exists(path.join(this.appRoot, ".git"))) {
      return { ok: false, reason: "This is not a git checkout." };
    }
    return { ok: true };
  }

  plan(o: ApplyOptions): SpawnPlan {
    const env = {
      ...o.env,
      STAGE_UPDATE_BRANCH: o.track,
      // Switching tracks: check out the branch, force-pointed at origin, first.
      STAGE_UPDATE_CHECKOUT: o.checkout ? "1" : "",
      // The release to land on; unset follows the branch tip (a track never released).
      ...(o.version ? { STAGE_UPDATE_TAG: o.version } : {}),
    };
    if (this.platform === "win32") {
      return {
        command: "powershell.exe",
        args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", this.script()],
        env,
      };
    }
    return { command: "bash", args: [this.script()], env };
  }
}
