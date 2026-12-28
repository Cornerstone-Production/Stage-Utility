// How an install updates: one strategy per install kind. plan() returns what to
// spawn so tests can inspect it without launching a child.

import * as fs from "node:fs";

import { APP_ROOT } from "../app-root.js";
import { GitStrategy } from "./git-strategy.js";
import { HomebrewStrategy } from "./homebrew-strategy.js";
import type { InstallKind } from "./install-kind.js";
import { TarballStrategy } from "./tarball-strategy.js";

export interface SpawnPlan {
  command: string;
  args: string[];
  env: Record<string, string>;
  /** Packaged strategies must set cwd because the update replaces the default install root. */
  cwd?: string;
}

export interface ApplyOptions {
  /** Branch or release track: "main" or "beta". */
  track: string;
  /** True when switching tracks rather than updating on the current one. */
  checkout: boolean;
  /** Build everything but stop short of the restart, leaving a marker. */
  deferRestart: boolean;
  /** Pin an exact release, or null for the newest on the track. */
  version: string | null;
  /**
   * The one release this run may install although it is older than the one
   * installed: a track switch's target, which can be a lower version (beta to
   * stable). Set by switchTrack's launch alone; null on every other run. Required,
   * so each caller says which it is. Only the git script reads it.
   */
  stepDown: string | null;
  /** Protocol vars: STAGE_UPDATE_PROGRESS, _RESULT, _LOG, _SERVER_PID, and so on. */
  env: Record<string, string>;
}

export interface UpdateStrategy {
  readonly kind: InstallKind;
  /** Whether its script asks the server to stop through POST /api/update/exit-for-update.
   *  Only such a run is handed the token to ask with (updater.ts launch). */
  readonly asksToStop: boolean;
  /** False where the update restarts the server itself, so no restart can be held for the operator. */
  readonly canDeferRestart: boolean;
  /** Check before spawning because the child is detached with stdio ignored. */
  canApply(): { ok: true } | { ok: false; reason: string };
  plan(options: ApplyOptions): SpawnPlan;
}

/** The only kind-to-strategy map. Null for unknown, so the caller can name what it detected. */
export function selectStrategy(
  kind: InstallKind,
  platform: NodeJS.Platform,
  exists: (p: string) => boolean = fs.existsSync,
  appRoot: string = APP_ROOT,
): UpdateStrategy | null {
  if (kind === "git") return new GitStrategy(appRoot, platform, exists);
  if (kind === "tarball") return new TarballStrategy(platform);
  if (kind === "homebrew") return new HomebrewStrategy(exists);
  return null;
}
