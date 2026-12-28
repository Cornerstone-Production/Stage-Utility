// build-inputs.ts — did an update change something `npm run build` is made from?
//
// update.sh and update.ps1 skip the build when nothing it reads changed. Which paths those
// are lives here, once, so the two scripts cannot disagree and a test can run the real rule.
//
// Usage:  git diff --name-only <old> <new> | node scripts/build-inputs.ts
//         node scripts/build-inputs.ts --newer-than <build output>...   (run in the checkout)
// Output: true | false      (an unreadable or empty list reports true: do the work. A caller whose
//                            `git diff` failed passes nothing, and a real update never changes no file)

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { isMain } from "./is-main.ts";

/** Sorted, one per line. A path that starts with any of these is a build input. */
export const BUILD_INPUT_PREFIXES = [
  "app.html",
  "index.html",
  "landing.html",
  "main/", // the interface and the page's Worker both build from shared modules here
  "postcss.config",
  "public/", // copied into the interface, and the page's icons are read from it
  "publish/servicecue/src/", // the Worker, bundled into build/servicecue
  "publish/servicecue/wrangler", // its compatibility date, bindings and asset rules
  "renderer/",
  "scripts/servicecue-bundle.ts",
  "servicecue.html",
  "stageplots.html",
  "tailwind.config",
  "tsconfig",
  "vite.config",
  "vite.servicecue.config",
];

/** Sorted, one per line. Paths a prefix above matches that no build reads. */
export const NOT_BUILD_INPUTS = [
  "tsconfig.tooling.json", // type-checks the tooling only; vite and the Worker's bundle never read it
];

/** Does any changed path need a rebuild? */
export function needsBuild(paths: string[]): boolean {
  return paths.some((p) => !NOT_BUILD_INPUTS.includes(p) && BUILD_INPUT_PREFIXES.some((prefix) => p.startsWith(prefix)));
}

/** The command's answer: an empty list is a failed `git diff`, not a diff of nothing, so it rebuilds. */
export function listNeedsBuild(paths: string[]): boolean {
  return paths.length === 0 || needsBuild(paths);
}

/** The newest modification time under `target` (a file, or every file in a directory), in ms. -Infinity when it is missing or empty. */
export function newestMtime(target: string): number {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(target);
  } catch {
    return -Infinity;
  }
  if (!stat.isDirectory()) return stat.mtimeMs;
  return Math.max(-Infinity, ...fs.readdirSync(target).map((name) => newestMtime(path.join(target, name))));
}

/**
 * The files among `tracked` that a build reads and that changed after `output` was written:
 * the output predates them, so it is not a build of this tree. A missing or empty output is
 * stale against everything, so the answer names every input. `tracked` is relative to `root`
 * (the checkout, which is the working directory unless a caller says otherwise); so is the answer.
 */
export function inputsNewerThan(output: string, tracked: string[], root = "."): string[] {
  const built = newestMtime(output);
  return tracked.filter((file) => needsBuild([file]) && newestMtime(path.join(root, file)) > built);
}

if (isMain(import.meta.url, process.argv[1]) && process.argv[2] === "--newer-than") {
  const tracked = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8", maxBuffer: 1 << 26 }).split("\0").filter(Boolean);
  const stale = process.argv.slice(3).flatMap((output) => (newestMtime(output) === -Infinity ? [`${output} (missing)`] : inputsNewerThan(output, tracked).map((f) => `${f} (newer than ${output})`)));
  process.stdout.write(stale.map((l) => `${l}\n`).join(""));
  process.exitCode = stale.length > 0 ? 1 : 0;
} else if (isMain(import.meta.url, process.argv[1])) {
  let text = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (c) => (text += c));
  process.stdin.on("end", () => {
    process.stdout.write(String(listNeedsBuild(text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean))));
  });
  process.stdin.on("error", () => process.stdout.write("true"));
}
