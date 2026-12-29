// build-tools.ts — is everything `npm run build` needs in node_modules?
//
//   node --no-warnings scripts/build-tools.ts     (run in the checkout)
//
// Exit 0, saying nothing, when it is. Exit 1 and one line naming what is not there.
//
// An install whose updates take the release's own pages (scripts/fetch-web-build.ts) holds
// no build tools, or old ones: an update that changes only them installs nothing. When one
// of its updates does have to build, update.sh and update.ps1 ask this, even when the
// dependencies did not change, and install first if the answer is no.
//
// Judged by each package's own package.json against package-lock.json, not by a record of
// what was last installed: a record can outlive the files it is about. Every package counts,
// since the build reads the app's own ones too. An optional one, a build for another
// platform most often, may be missing, but not be another version.

import * as fs from "node:fs";
import * as path from "node:path";
import { isMain } from "./is-main.ts";

/** The packages package-lock.json names that `root` does not have at that version, as `<path>@<version>`. */
export function missingPackages(root = "."): string[] {
  const lock = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8")) as { packages?: Record<string, { version?: string; link?: boolean; optional?: boolean; devOptional?: boolean }> };
  return Object.entries(lock.packages ?? {}).flatMap(([at, want]) => {
    if (!at.startsWith("node_modules/") || want.link) return [];
    let have: unknown;
    try {
      have = (JSON.parse(fs.readFileSync(path.join(root, at, "package.json"), "utf8")) as { version?: unknown }).version;
    } catch {
      if (want.optional || want.devOptional) return [];
    }
    return have === want.version ? [] : [`${at.replace(/^.*node_modules\//, "")}@${want.version}`];
  });
}

if (isMain(import.meta.url, process.argv[1])) {
  const missing = missingPackages();
  if (missing.length > 0) {
    const more = missing.length > 1 ? ` and ${missing.length - 1} more` : "";
    console.log(`node_modules does not have ${missing[0]!.replace(/[^\w@./+-]/g, "?")}${more}, which a build needs`);
    process.exitCode = 1;
  }
}
