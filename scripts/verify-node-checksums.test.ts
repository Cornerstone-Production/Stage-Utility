// verify-node-checksums.sh against a real signed SHASUMS256.txt.asc (Node 24.18.1, kept as a
// fixture) and copies of it that were changed. The check exists so the Node runtime in every
// install is verified by the Node team's signature, not by a checksum from the download host:
// a list whose text was edited, or that was never signed, must not come out as verified.
// Needs gpg, as the release job does; without it these are skipped, loudly.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./verify-node-checksums.sh", import.meta.url));
const FIXTURE = fs.readFileSync(fileURLToPath(new URL("./fixtures/node-v24.18.1-SHASUMS256.txt.asc", import.meta.url)), "utf8");
const HAS_GPG = spawnSync("gpg", ["--version"]).status === 0;
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "verify-node-"));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

function verify(name: string, signed: string) {
  const input = path.join(scratch, `${name}.asc`);
  const out = path.join(scratch, `${name}.txt`);
  fs.writeFileSync(input, signed);
  const r = spawnSync(SCRIPT, [input, out], { encoding: "utf8" });
  return { status: r.status, stderr: r.stderr, out: fs.existsSync(out) ? fs.readFileSync(out, "utf8") : null };
}

describe("verify-node-checksums.sh", { skip: HAS_GPG ? false : "gpg is not installed: the release job needs it, this check cannot run here" }, () => {
  it("accepts the signed list and writes the signed text", () => {
    const r = verify("good", FIXTURE);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.out ?? "", /^[0-9a-f]{64} {2}node-v24\.18\.1-linux-x64\.tar\.xz$/m);
  });

  it("refuses a list whose signed text was edited, and writes nothing", () => {
    const edited = FIXTURE.replace(/^([0-9a-f]{8})([0-9a-f])(?=[0-9a-f]{55} {2}node-v24\.18\.1-linux-x64\.tar\.xz$)/m, (_m, head: string, c: string) => `${head}${c === "0" ? "1" : "0"}`);
    assert.notEqual(edited, FIXTURE, "the edit did not change the fixture");
    const r = verify("edited", edited);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /signature check failed/);
    assert.equal(r.out, null);
  });

  it("refuses a list that carries no signature", () => {
    const unsigned = FIXTURE.replace(/^-----BEGIN PGP SIGNED MESSAGE-----\nHash: SHA256\n\n/, "").replace(/-----BEGIN PGP SIGNATURE-----[\s\S]*$/, "");
    const r = verify("unsigned", unsigned);
    assert.equal(r.status, 1);
    assert.equal(r.out, null);
  });
});
