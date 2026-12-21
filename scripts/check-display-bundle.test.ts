// The display-bundle check (check-display-bundle.ts), over small builds written here.
//
// CI runs the script itself over the real build after the Build step; the test shards have no
// build. These pin what that run depends on: it reads both pages a panel can load, follows every
// way a chunk loads another, tells a lookbehind from a named group, leaves a chunk no page loads
// alone, and fails rather than passes when it finds nothing to read.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

import { scanDisplayBundle } from "./check-display-bundle.ts";

const dirs: string[] = [];
after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

/** A renderer build: `files` maps a path under it to its text. */
function build(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "display-bundle-"));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

const PAGE = `<!doctype html><html><head>
<script>document.documentElement.classList.add("kiosk");</script>
<script type="module" crossorigin src="/assets/main-A.js"></script>
<link rel="modulepreload" crossorigin href="/assets/styles-B.js">
<link rel="modulepreload" crossorigin href="/assets/preload-P.js">
<link rel="stylesheet" href="/assets/styles-C.css">
</head><body></body></html>`;

/** A display build with every kind of load, and `extra` text appended to one chunk. */
function displayBuild(chunk: string, extra: string): string {
  const files: Record<string, string> = {
    "index.html": PAGE,
    "app.html": `<script type="module" src="/assets/app-G.js"></script>`,
    "assets/main-A.js": `import{a}from"./styles-B.js";a();`,
    "assets/styles-B.js": [
      "export const a=()=>0;",
      "const h=()=>import(`./hls-D.js`);",
      "new SharedWorker(new URL(`/assets/sse-E.js`,``+import.meta.url),{type:`module`});",
    ].join(""),
    "assets/hls-D.js": `import"./vendor-F.js";export{};`,
    "assets/sse-E.js": `self.onconnect=()=>{};`,
    "assets/vendor-F.js": `export{};`,
    "assets/styles-C.css": `.x{}`,
    "assets/preload-P.js": `export{};`,
    "assets/app-G.js": `import{a}from"./styles-B.js";a();`,
    "assets/orphan-H.js": "const s=t.split(/(?<=[.!?])\\s+/);",
  };
  files[chunk] += extra;
  return build(files);
}

describe("check-display-bundle", () => {
  it("reaches every chunk either page loads, and not one no page loads", () => {
    const scan = scanDisplayBundle(displayBuild("assets/vendor-F.js", ""));
    assert.deepEqual(scan.errors, []);
    assert.deepEqual(scan.findings, []);
    assert.deepEqual(scan.chunks, [
      "assets/app-G.js",
      "assets/hls-D.js",
      "assets/main-A.js",
      "assets/preload-P.js",
      "assets/sse-E.js",
      "assets/styles-B.js",
      "assets/vendor-F.js",
    ]);
  });

  for (const [what, chunk] of [
    ["the display entry", "assets/main-A.js"],
    ["the operator app's entry (/servicecue)", "assets/app-G.js"],
    ["a chunk only a modulepreload names", "assets/preload-P.js"],
    ["a chunk both a modulepreload and an import name", "assets/styles-B.js"],
    ["a dynamically imported chunk", "assets/hls-D.js"],
    ["a chunk imported from a dynamic one", "assets/vendor-F.js"],
    ["the SharedWorker", "assets/sse-E.js"],
  ] as const) {
    it(`finds a lookbehind in ${what}`, () => {
      const scan = scanDisplayBundle(displayBuild(chunk, "const r=/(?<=a)b/;"));
      assert.deepEqual(scan.findings.map((f) => f.file), [chunk]);
    });
  }

  it("finds a negative lookbehind in a RegExp source string, as the minifier writes it", () => {
    const scan = scanDisplayBundle(displayBuild("assets/styles-B.js", "var C=RegExp(`x|(?<![\\\\ud800-\\\\udbff])[\\\\udc00-\\\\udfff]`,`g`);"));
    assert.equal(scan.findings.length, 1);
    assert.match(scan.findings[0]!.snippet, /\(\?<!\[/);
  });

  it("finds one written with the < escaped in a string", () => {
    const scan = scanDisplayBundle(displayBuild("assets/styles-B.js", 'var C=new RegExp("(?\\x3c=a)b");'));
    assert.equal(scan.findings.length, 1);
  });

  it("finds one in the page's inline script", () => {
    const dir = displayBuild("assets/main-A.js", "");
    fs.writeFileSync(path.join(dir, "index.html"), PAGE.replace("classList.add", "/(?<!x)y/.test(location.search);classList.add"));
    assert.deepEqual(scanDisplayBundle(dir).findings.map((f) => f.file), ["index.html inline script"]);
  });

  it("does not take a named group, or a lookahead, for a lookbehind", () => {
    const scan = scanDisplayBundle(displayBuild("assets/styles-B.js", "const r=/(?<year>\\d{4})-(?=\\d)(?!x)/;"));
    assert.deepEqual(scan.findings, []);
  });

  it("fails when there is no build, or one of the pages is missing", () => {
    assert.equal(scanDisplayBundle(build({})).errors.length, 2);
    const dir = displayBuild("assets/main-A.js", "");
    fs.rmSync(path.join(dir, "app.html"));
    assert.deepEqual(scanDisplayBundle(dir).errors.map((e) => e.split(" is not in")[0]), ["app.html"]);
  });

  it("fails when the page loads no script, rather than passing on nothing", () => {
    const dir = displayBuild("assets/main-A.js", "");
    fs.writeFileSync(path.join(dir, "index.html"), "<html><script>1</script></html>");
    assert.deepEqual(scanDisplayBundle(dir).errors, ["index.html loads no script, so there is nothing to check"]);
  });

  it("fails when a chunk imports one that is not there", () => {
    const dir = displayBuild("assets/main-A.js", "");
    fs.rmSync(path.join(dir, "assets", "vendor-F.js"));
    assert.deepEqual(scanDisplayBundle(dir).errors, ["assets/hls-D.js loads assets/vendor-F.js, which is not in the build"]);
  });
});
