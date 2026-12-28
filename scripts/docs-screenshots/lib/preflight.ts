// lib/preflight.ts — what run.ts checks before it starts anything: its arguments
// and whether the build it will screenshot is this checkout's.

import { execFileSync } from "node:child_process";
import path from "node:path";

import { inputsNewerThan } from "../../build-inputs.ts";
import { DEFAULT_PORT, REPO_ROOT } from "./server.ts";

export interface Args {
  only: string[] | null;
  port: number;
  serve: boolean;
  data: string | null;
  out: string;
}

/** The arguments, or an Error naming the one that is wrong. A flag with no value after it is an error, not a crash. */
export function parseArgs(argv: string[]): Args {
  const out: Args = { only: null, port: DEFAULT_PORT, serve: false, data: null, out: path.join(REPO_ROOT, "docs/images") };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const value = (): string => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === "--only") out.only = value().split(",").filter(Boolean);
    else if (a === "--port") {
      const raw = value();
      const port = Number(raw);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`--port needs a port number, not ${raw}`);
      out.port = port;
    } else if (a === "--serve") out.serve = true;
    else if (a === "--data") out.data = value();
    else if (a === "--out") out.out = path.resolve(value());
    else throw new Error(`unknown argument ${a}`);
  }
  return out;
}

/**
 * The files the renderer build is made from that changed after it was built, or the
 * build itself when it is missing. The server runs from source, so the build is the
 * only part of a screenshot that can show an old UI.
 */
export function staleBuild(root = REPO_ROOT): string[] {
  const output = path.join(root, "build/renderer");
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 }).split("\0").filter(Boolean);
  return inputsNewerThan(output, tracked, root);
}
