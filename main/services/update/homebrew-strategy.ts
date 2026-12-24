import * as fs from "node:fs";

import { EXIT_WAIT_SEC } from "../exit-bound.js";
import type { InstallKind } from "./install-kind.js";
import type { ApplyOptions, SpawnPlan, UpdateStrategy } from "./strategy.js";

/**
 * A launchd agent inherits a minimal PATH that usually lacks brew, so it is
 * resolved by absolute path: Apple silicon first, then Intel.
 */
export const BREW_PATHS = ["/opt/homebrew/bin/brew", "/usr/local/bin/brew"];

export const FORMULA = { main: "stage-utility", beta: "stage-utility-beta" } as const;

/** launchd's label for a formula's service. */
export const serviceLabel = (formula: string): string => `homebrew.mxcl.${formula}`;

/** True while the formula's label is registered in either domain: `brew services` as a user, or as root. */
const loaded = (formula: string): string =>
  `{ launchctl print "gui/$(id -u)/${serviceLabel(formula)}" >/dev/null 2>&1 || launchctl print "system/${serviceLabel(formula)}" >/dev/null 2>&1; }`;

/**
 * Boot out the label because bootstrap refuses an existing registration, then
 * wait for it to be gone: the server leaves through its way out (shutdown.ts),
 * so it is given EXIT_WAIT_SEC, polled every 0.25 s, before the restart goes
 * ahead regardless, saying so on a [brew] line in update.log. Exits 0 either
 * way: it sits inside `&&` chains.
 */
export const bootout = (formula: string): string =>
  `(launchctl bootout "gui/$(id -u)/${serviceLabel(formula)}" 2>/dev/null || ` +
  `launchctl bootout "system/${serviceLabel(formula)}" 2>/dev/null || true; ` +
  `for _ in $(seq 1 ${EXIT_WAIT_SEC * 4}); do ` +
  `${loaded(formula)} || break; ` +
  `sleep 0.25; done; ` +
  `if ${loaded(formula)}; then ` +
  `echo "[brew] ${serviceLabel(formula)} was still loaded ${EXIT_WAIT_SEC} s after bootout; going on"; fi)`;

/** `bin` is the launchctl to run, as shell text: the relaunch helper passes `"$lc"` (relaunch.ts). */
export const kickstartLabel = (label: string, opts: { kill: boolean; bin?: string }): string => {
  // Use -k only where a surviving process would serve from a deleted keg.
  const flags = opts.kill ? "-k -p" : "-p";
  const bin = opts.bin ?? "launchctl";
  return (
    `${bin} kickstart ${flags} "gui/$(id -u)/${label}" 2>/dev/null || ` +
    `${bin} kickstart ${flags} "system/${label}" 2>/dev/null || true`
  );
};

/** True while the formula's service has a running process, in either domain. */
const isRunning = (formula: string): string =>
  `{ launchctl print "gui/$(id -u)/${serviceLabel(formula)}" 2>/dev/null || ` +
  `launchctl print "system/${serviceLabel(formula)}" 2>/dev/null; } | grep -q "state = running"`;

/** The same, in a subshell so it can sit inside an `&&` chain. */
const kickstart = (formula: string): string => `(${kickstartLabel(serviceLabel(formula), { kill: true })})`;

/** Result keys match the updater's readResult(): ok, finishedAt, log, and `untried` on a
 *  failure that came before anything was tried against the release (a download or a tap
 *  refresh that failed, a tap with nothing newer): the schedule does not hold the release
 *  for it. `error` is placed inside double quotes, so a shell variable in it (`$reason`)
 *  expands; whatever it holds must already be JSON-escaped. Shared by the shell strategies. */
export const writeResult = (ok: boolean, error: string, untried = false): string =>
  `if [ -n "$STAGE_UPDATE_RESULT" ]; then ` +
  `printf '{"ok":%s,"finishedAt":"%s","log":"%s"${untried ? ',"untried":true' : ""}}' ${ok} "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${error}" > "$STAGE_UPDATE_RESULT"; fi`;

/** Capture brew and launchctl output because the detached script's stdio is ignored. */
const logCapture =
  `[ -n "$STAGE_UPDATE_LOG" ] && exec >> "$STAGE_UPDATE_LOG" 2>&1; ` +
  `echo "[brew] run starting $(date -u +%Y-%m-%dT%H:%M:%SZ)"`;

export class HomebrewStrategy implements UpdateStrategy {
  readonly kind: InstallKind = "homebrew";
  readonly asksToStop = false;
  readonly canDeferRestart = false;

  constructor(private readonly exists: (p: string) => boolean = fs.existsSync) {}

  private brew(): string | null {
    return BREW_PATHS.find((p) => this.exists(p)) ?? null;
  }

  canApply(): { ok: true } | { ok: false; reason: string } {
    if (!this.brew()) {
      return { ok: false, reason: `Could not find brew. Looked in: ${BREW_PATHS.join(", ")}.` };
    }
    return { ok: true };
  }

  plan(o: ApplyOptions): SpawnPlan {
    const brew = this.brew() ?? BREW_PATHS[0];
    const target = o.track === "beta" ? FORMULA.beta : FORMULA.main;
    const other = target === FORMULA.beta ? FORMULA.main : FORMULA.beta;

    // Restart outside the && chain because brew can stop the service before it fails.
    const restart = [
      bootout(target),
      `${brew} services restart ${target}; services_rc=$?`,
      kickstart(target),
    ].join("; ");
    const script = o.checkout
      ? [
          logCapture + "; ",
          [
            `${brew} update`,
            `${brew} info ${target} >/dev/null`,
            bootout(other),
            `${brew} uninstall ${other} || true`,
            `${brew} install ${target}`,
            bootout(target),
            writeResult(true, ""),
            `${brew} services start ${target}`,
            kickstart(target),
          ].join(" && "),
          " || { ",
          writeResult(false, "brew track switch failed - see update.log"),
          "; }",
        ].join("")
      : [
          logCapture,
          `${brew} update || { ` +
            writeResult(
              false,
              "brew update failed - could not refresh the tap. Nothing was changed or restarted.",
              true,
            ) +
            `; exit 0; }`,
          `before=$(${brew} list --versions ${target})`,
          `${brew} upgrade ${target}; brew_rc=$?`,
          `after=$(${brew} list --versions ${target})`,
          `if [ "$brew_rc" -ne 0 ]; then if ${isRunning(target)}; then ` +
            writeResult(false, "brew upgrade failed - see update.log. The service was not interrupted.") +
            `; else ${restart}; sleep 3; ` +
            writeResult(
              false,
              "brew upgrade failed - see update.log. The service was restarted on the version already installed.",
            ) +
            `; fi; exit 0; fi`,
          // Brew installs from the tap, so a no-op while the tap catches up must leave the server running.
          `if [ "$before" = "$after" ]; then ` +
            writeResult(
              false,
              "brew has no newer build yet - the tap usually catches up within minutes of a release. Nothing was restarted.",
              true,
            ) +
            `; exit 0; fi`,
          // Write the successful result before the restart kills the server.
          writeResult(true, ""),
          restart,
          `sleep 3; if [ "$services_rc" -ne 0 ] && ! ${isRunning(target)}; then ` +
            writeResult(false, "brew upgraded but the service did not restart - see update.log") +
            `; fi`,
        ].join("; ");

    // "/" and not the keg: brew deletes the old keg mid-run (see SpawnPlan.cwd).
    return { command: "bash", args: ["-c", script], env: { ...o.env }, cwd: "/" };
  }
}
