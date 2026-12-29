// write-shim.ts — a stand-in program for a script under test.
//
//   const bin = scratchDir(t);
//   writeShim(bin, "launchctl", `echo "$*" >> "${calls}"`);
//   spawnSync("bash", [script], { env: { PATH: `${bin}:/usr/bin:/bin` } });
//
// The scripts these tests run install, update and restart things. A stand-in that is not
// found, or cannot be run, is passed over in silence and the machine's real program runs in
// its place, so each way that could happen is an error here.

import { chmodSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Write `name` into `dir` as a program that runs `body`, and return its path. `body` is
 * /bin/sh, with the call's own arguments in "$@"; one starting with `#!` is written as it is.
 *
 * `dir` must exist and be absolute: a relative one on PATH is looked up from wherever the
 * script has moved to. What is at the path already is replaced, never written into: it may
 * be a link to the real program. It can be run whatever the umask, which `mode` alone, on a
 * new file or an old one, does not promise.
 */
export function writeShim(dir: string, name: string, body: string): string {
  if (!path.isAbsolute(dir)) throw new Error(`writeShim: "${dir}" is not an absolute path, so PATH would not find ${name} there from another folder`);
  if (path.basename(name) !== name || name === "" || name === "." || name === "..") throw new Error(`writeShim: "${name}" is not the name of a program`);
  const file = path.join(dir, name);
  rmSync(file, { force: true });
  writeFileSync(file, body.startsWith("#!") ? body : `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}
