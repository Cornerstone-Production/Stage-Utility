import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { SourceProgram, scanSource, sourceFiles as shippedFiles } from "../fixtures/ast-scan.js";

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
  "main/services/shutdown.ts":
    "SIGTERM/SIGINT shutdown (server.ts registers it) — the service manager is stopping us on purpose, so a kickstart would fight it",
  "main/services/update/relaunch.ts":
    "inside exitForRestart itself — the sanctioned exit, which spawns the kickstart first",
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

/** Where `file` calls `name`, parsed: a comment or a string naming the call is not one. */
const callsTo = (file: string, name: string, text?: string) =>
  scanSource(file, (n) => ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === name, text);

/** Whether `n` sits inside a function, so it does not run as the module loads. */
const hasFunctionAncestor = (n: ts.Node): boolean => {
  for (let p = n.parent; p; p = p.parent) if (ts.isFunctionLike(p)) return true;
  return false;
};

/** server.ts's calls to `name` that are statements of the module itself, run as it loads. */
const registrations = (name: string, text?: string) =>
  callsTo("server.ts", name, text).filter(({ node }) => ts.isExpressionStatement(node.parent) && ts.isSourceFile(node.parent.parent));
const signalRegistrations = (text?: string) => registrations("exitOnSignals", text);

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

  it("server.ts ends a SIGTERM or SIGINT through exitOnSignals, which writes what the archive holds", () => {
    // shutdown.test.ts runs exitOnSignals under a real signal; this ties it to
    // the entry point, which no test can boot. Parsed, so the call in a comment
    // or a string does not count: shown on the file itself with the call commented out.
    const text = fs.readFileSync(path.join(REPO, "server.ts"), "utf8");
    const found = signalRegistrations(text);
    assert.equal(found.length, 1, "server.ts must register its shutdown with exitOnSignals(), once, as it loads");
    const call = found[0]!.node.parent;
    const commented = text.slice(0, call.getStart()) + "/* " + text.slice(call.getStart(), call.getEnd()) + " */" + text.slice(call.getEnd());
    assert.equal(signalRegistrations(commented).length, 0, "a commented-out call was counted");
  });

  it("every restart path goes through exitForRestart", () => {
    // The three sites that expect something to bring the process back. Each must
    // call it — parsed as a call, so an import, a comment or a string does not satisfy this.
    const callers = [
      "main/services/routes/system-routes.ts", // operator restart + config restore
      "main/services/updater.ts", // restart after an applied update
      "main/services/update/relaunch.ts", // uncaughtException (exitOnCrash)
    ];
    for (const rel of callers) {
      assert.ok(callsTo(rel, "exitForRestart").length > 0, `${rel} must restart through exitForRestart()`);
    }
    // exitOnCrash is that handler only once server.ts registers it, as it loads.
    assert.equal(registrations("exitOnCrash").length, 1, "server.ts must register its crash handler with exitOnCrash(), once, as it loads");
  });

  it("server.ts writes the rows the last way out kept, as it starts", () => {
    // The other end of the way out: rows it could not write wait in a file
    // until this runs (sample-archive.ts recoverExitRows). Parsed, and only a
    // call made as the module loads, not one inside a function or a comment.
    const atLoad = scanSource(
      "server.ts",
      (n) =>
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === "recoverExitRows" &&
        !hasFunctionAncestor(n),
    );
    assert.equal(atLoad.length, 1, "server.ts must call sampleArchive.recoverExitRows() once, as it loads");
  });

  it("server.ts waits for that before anything can record a row or keep one", () => {
    // It rewrites the file it reads, so a row kept in it meanwhile (keepUnwritten,
    // on a stop) would be lost. Nothing has started, and no stop is handled, until it is done.
    const awaited = scanSource("server.ts", (n) => ts.isAwaitExpression(n) && n.expression.getText().startsWith("sampleArchive.recoverExitRows()"));
    assert.equal(awaited.length, 1, "server.ts must await sampleArchive.recoverExitRows()");
    const begins = scanSource("server.ts", (n) => ts.isCallExpression(n) && /^(exitOnSignals|\w+\.(init|start|on\w+))$/.test(n.expression.getText()) && !hasFunctionAncestor(n));
    assert.ok(begins.length > 5, "the scan found nothing that starts");
    assert.deepEqual(begins.filter((b) => b.node.pos < awaited[0]!.node.pos).map((b) => b.at), [], "started before the kept rows were written");
  });
});

// Every reference to a member or function that restarts this server, or starts an
// update or restore that ends in one, found by the type checker, which binds a
// name to its declaration: an `as` import, a method read off any instance, a
// string key (`updater["restart"]()`) and a destructured name
// (`const { restart } = updater`) are all seen. A reference that is not itself a
// call (`const go = updater.restart`, `.bind`, that destructuring) is listed as
// "(not called)" and so needs a line here too. The exitForRestart entries are what
// holds each restart path to going through it. The update lock is the question each
// must answer first (service-activity.ts restartLock); a route answers it with
// lockAllows, which update-lock-route.test.ts drives for each. A reference not in
// this list fails here until it is listed with how the lock holds it, or why it
// need not.
//
// Not seen, whatever is written: the updater handed to a parameter typed
// structurally (`{ restart(): unknown }`) and called there, which names no
// reference to the member; and an element access by a key that is not one string.
//
// Proven red: deleting `lockAllows(...)` from the restart route, keeping the call
// and dropping its answer, or moving `if (!lockAllows(...)) return` into a nested
// block, fails the second test; a new `updater.restart()` anywhere, a config
// restore's exitForRestart swapped for a bare timed exit, and a new route calling
// `updater["restart"]()` or a destructured `restart`, fail the first.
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
  // uncaughtException: a fatal exit, not a choice. server.ts registers it (checked above).
  "main/services/update/relaunch.ts:exitOnCrash exitForRestart",
  // The update script asking to stop for its restart: exit-for-update.ts checks
  // restartLock itself (a held restart is a 409 the script leaves pending).
  "main/services/updater.ts:exitForUpdate exitForRestart",
  // Inside the restart the route gated.
  "main/services/updater.ts:restart exitForRestart",
  // Switching to the track already followed is an update, gated by the track route.
  "main/services/updater.ts:switchTrack Updater.applyUpdate",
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

  it("each one in a route comes after `if (!lockAllows(...)) return`, a statement of the block that holds it", () => {
    const lockAllows = program.topLevel("main/services/routes/system-routes.ts", "lockAllows");
    const inRoutes = found.filter((r) => r.at.startsWith("main/services/routes/"));
    assert.ok(inRoutes.length > 0);
    // Asked AND obeyed: a lockAllows whose answer is dropped gates nothing.
    const refuses = (statement: ts.Statement): boolean => {
      if (!ts.isIfStatement(statement) || !ts.isReturnStatement(statement.thenStatement)) return false;
      const not = statement.expression;
      return ts.isPrefixUnaryExpression(not) && not.operator === ts.SyntaxKind.ExclamationToken && ts.isCallExpression(not.operand) && program.checker.getSymbolAtLocation(not.operand.expression) === lockAllows;
    };
    // A check inside another block (`if (x) { if (!lockAllows(...)) return; }`) runs
    // only sometimes, so only a statement that comes before the one holding the call,
    // in a block around it and no further out than its function, gates it.
    const gated = (node: ts.Node): boolean => {
      for (let child = node; !ts.isFunctionLike(child.parent); child = child.parent) {
        const parent = child.parent;
        if (ts.isBlock(parent) && parent.statements.slice(0, parent.statements.indexOf(child as ts.Statement)).some(refuses)) return true;
      }
      return false;
    };
    for (const r of inRoutes) {
      assert.ok(gated(r.node), `${r.at} ${r.name} (line ${r.node.getSourceFile().getLineAndCharacterOfPosition(r.node.pos).line + 1}) runs without "if (!lockAllows(...)) return" as a statement before it in its own block`);
    }
  });
});
