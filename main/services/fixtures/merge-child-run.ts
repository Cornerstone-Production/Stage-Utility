// merge-child-run.ts: run merge-child.ts, one server start, to its end.

import { spawn } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { within } from "./within.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TSX = path.resolve(HERE, "..", "..", "..", "node_modules", "tsx", "dist", "loader.mjs");

/** What the child printed last, and every other line it wrote; null for one a signal ended before it said anything. */
export interface ChildAnswer {
  rows: { a: string[]; t: string[] };
  lines: string[];
  [field: string]: any;
}

/** Run the child on `data` with these arguments; with a signal, send it once the child says READY. A child still running after 40 s is ended and fails the test. */
export async function mergeChild(data: string, args: string[], signal?: NodeJS.Signals): Promise<ChildAnswer | null> {
  const child = spawn(process.execPath, ["--import", TSX, path.join(HERE, "merge-child.ts"), ...args], {
    env: { ...process.env, STAGE_UTILITY_DATA: data, HOME: path.join(data, "home"), STAGE_UTILITY_INSTALL_KIND: "git" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "", err = "", ready = false;
  child.stderr.on("data", (b: Buffer) => (err += b.toString()));
  child.stdout.on("data", (b: Buffer) => {
    out += b.toString();
    if (ready || !out.includes("READY\n")) return;
    ready = true;
    if (signal) child.kill(signal);
  });
  const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
  try {
    await within(exited, `merge-child ${args.join(" ")} to end`, 40_000);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  if (signal && !ready) throw new Error(`merge-child ${args.join(" ")} never reached the call:\n${out}\n${err}`);
  const lines = `${err}${out}`.trim().split("\n");
  const last = lines.filter((l) => l.startsWith("{")).at(-1);
  if (last) return { ...(JSON.parse(last) as ChildAnswer), lines };
  if (signal) return null;
  throw new Error(`merge-child ${args.join(" ")} said nothing:\n${out}\n${err}`);
}
