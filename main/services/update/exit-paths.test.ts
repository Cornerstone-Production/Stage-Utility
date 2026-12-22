import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { SourceProgram, sourceFiles as shippedFiles } from "../fixtures/ast-scan.js";

// Every way this process can end, enumerated.
//
// On launchd a background job that exits has its KeepAlive respawn PARKED
// ("pended nondemand spawn = inefficient"): the box stays dark until a human
// runs `launchctl kickstart`. exitForRestart() exists to pair the exit with a
// detached kickstart so that cannot happen, and relaunch.test.ts covers the
// script it builds — thoroughly, and beside the point.
//
// Nothing covered the CALL SITES. Proven, not assumed: replacing
// system-routes.ts's `exitForRestart(1200)` with `setTimeout(() => process.exit(0), 1200)`
// — the exact pre-fix code behind a config restore that left a Homebrew box dark
// — left all 1308 tests passing. The only complaint was tsc noticing an unused
// import, which anyone making that change deletes along with the call.
//
// So this asserts the EXACT set of direct exits, not a floor. A floor with slack
// is how three config stores went missing from every backup with the suite green.
// A new exit path fails here until it is either routed through exitForRestart or
// added below with a reason.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(HERE, "..", "..", "..");

/**
 * The only two places allowed to end the process directly.
 *
 * Deliberately keyed by file AND reason: a future reader deciding whether their
 * new exit belongs here has to answer "is the service manager already stopping
 * me, or am I expecting it to bring me back?"
 */
const ALLOWED_DIRECT_EXITS: Record<string, string> = {
  "main/services/update/relaunch.ts":
    "inside exitForRestart itself — the sanctioned exit, which spawns the kickstart first",
  "server.ts":
    "SIGTERM/SIGINT shutdown — the service manager is stopping us on purpose, so a kickstart would fight it",
};

/** Every shipped .ts under main/, plus server.ts. Tests excluded. */
function sourceFiles(): string[] {
  const out: string[] = [path.join(REPO, "server.ts")];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) out.push(full);
    }
  };
  walk(path.join(REPO, "main"));
  return out;
}

describe("process exit paths", () => {
  it("only the two sanctioned files end the process directly", () => {
    const found = new Map<string, number>();
    for (const file of sourceFiles()) {
      // Matched on the CALL, not the identifier: prose about exiting cannot
      // satisfy this, and a comment that contains the call text only ever ADDS a
      // site — failing loudly, which is the safe direction to be wrong in.
      const hits = (fs.readFileSync(file, "utf8").match(/process\.exit\(/g) ?? []).length;
      if (hits > 0) found.set(path.relative(REPO, file), hits);
    }

    assert.deepEqual(
      [...found.keys()].sort(),
      Object.keys(ALLOWED_DIRECT_EXITS).sort(),
      "a file ends the process directly without being listed in ALLOWED_DIRECT_EXITS — " +
        "route it through exitForRestart(), or add it with the reason it is exempt",
    );
  });
});

// Every call that restarts this server, or starts an update or restore that ends in
// a restart, found by the type checker (an `as` import or a method read off any
// instance is still the call). The exitForRestart entries are what holds each
// restart path to going through it. The update lock is the question each must answer
// first (service-activity.ts restartLock); a route answers it with lockAllows,
// which update-lock-route.test.ts drives for each. A call not in this list fails
// here until it is listed with how the lock holds it, or why it need not.
//
// Proven red: deleting `lockAllows(...)` from the restart route, or keeping the call
// and dropping its answer, fails the second test; a new `updater.restart()`
// anywhere, or a config restore's exitForRestart swapped for a bare timed exit,
// fails the first.
const RESTART_CALLS = [
  // Restoring a recall goes through apply; reached only from the recall route below.
  "main/services/config-snapshot.ts:recall ConfigSnapshotService.apply",
  // The five routes: each behind lockAllows in its own block (checked below).
  "main/services/routes/system-routes.ts:systemRoutes ConfigSnapshotService.apply",
  "main/services/routes/system-routes.ts:systemRoutes ConfigSnapshotService.recall",
  "main/services/routes/system-routes.ts:systemRoutes Updater.applyUpdate",
  "main/services/routes/system-routes.ts:systemRoutes Updater.restart",
  "main/services/routes/system-routes.ts:systemRoutes Updater.switchTrack",
  "main/services/routes/system-routes.ts:systemRoutes exitForRestart",
  "main/services/routes/system-routes.ts:systemRoutes exitForRestart",
  // The scheduled auto-update: shouldAutoApply holds it while restartLock is active.
  "main/services/stage-controller.ts:updateCheckTick Updater.applyUpdate",
  // Inside the restart the route gated.
  "main/services/updater.ts:restart exitForRestart",
  // Switching to the track already followed is an update, gated by the track route.
  "main/services/updater.ts:switchTrack Updater.applyUpdate",
  // uncaughtException: a fatal exit, not a choice.
  "server.ts:<module> exitForRestart",
];

describe("calls that restart the server", () => {
  const program = new SourceProgram([...shippedFiles("main"), "server.ts"]);
  const member = (cls: ts.Symbol, name: string): ts.Symbol => {
    const m = cls.members?.get(ts.escapeLeadingUnderscores(name));
    if (!m) throw new Error(`${cls.name} declares no ${name}`);
    return m;
  };
  const updater = program.exported("main/services/updater.ts", "Updater");
  const snapshots = program.topLevel("main/services/config-snapshot.ts", "ConfigSnapshotService");
  const targets: [string, ts.Symbol][] = [
    ["exitForRestart", program.exported("main/services/update/relaunch.ts", "exitForRestart")],
    ["Updater.restart", member(updater, "restart")],
    ["Updater.applyUpdate", member(updater, "applyUpdate")],
    ["Updater.switchTrack", member(updater, "switchTrack")],
    ["ConfigSnapshotService.apply", member(snapshots, "apply")],
    ["ConfigSnapshotService.recall", member(snapshots, "recall")],
  ];
  const found = targets.flatMap(([name, symbol]) => program.references(symbol).map((r) => ({ ...r, name })));

  it("are exactly the listed ones", () => {
    assert.deepEqual(
      found.map((r) => `${r.at} ${r.name}${r.called ? "" : " (not called)"}`).sort(),
      [...RESTART_CALLS].sort(),
      "a call that restarts the server is not in RESTART_CALLS: hold it with the update lock (lockAllows in a route, restartLock elsewhere), then list it with how",
    );
  });

  it("each one in a route comes after `if (!lockAllows(...)) return` in the same route", () => {
    const lockAllows = program.topLevel("main/services/routes/system-routes.ts", "lockAllows");
    const inRoutes = found.filter((r) => r.at.startsWith("main/services/routes/"));
    assert.ok(inRoutes.length > 0);
    for (const r of inRoutes) {
      // The route's block: the then-branch of the nearest `if` holding the call.
      let block: ts.Node | undefined = r.node;
      while (block && !(ts.isIfStatement(block.parent) && block.parent.thenStatement === block)) block = block.parent;
      assert.ok(block, `${r.at} ${r.name} is not inside a route's if block`);
      // Asked AND obeyed: a lockAllows whose answer is dropped gates nothing.
      const refuses = (call: ts.CallExpression): boolean => {
        const not = call.parent;
        const branch = not.parent;
        return ts.isPrefixUnaryExpression(not) && not.operator === ts.SyntaxKind.ExclamationToken && ts.isIfStatement(branch) && branch.expression === not && ts.isReturnStatement(branch.thenStatement);
      };
      let gated = false;
      const visit = (n: ts.Node): void => {
        if (ts.isCallExpression(n) && n.end <= r.node.pos && program.checker.getSymbolAtLocation(n.expression) === lockAllows && refuses(n)) gated = true;
        ts.forEachChild(n, visit);
      };
      visit(block);
      assert.ok(gated, `${r.at} ${r.name} (line ${r.node.getSourceFile().getLineAndCharacterOfPosition(r.node.pos).line + 1}) runs without "if (!lockAllows(...)) return" before it`);
    }
  });
});
