// The display-bundle check (check-display-bundle.ts), over small builds written here.
//
// CI runs the script itself over the real build after the Build step; the test shards have no
// build. These pin what that run depends on: it reads both pages a panel can load, follows every
// way a chunk loads another, tells a lookbehind from a named group, leaves a chunk no page loads
// alone, and fails rather than passes when it finds nothing to read. And that a dynamic viewport
// unit in a stylesheet or inline style either page loads has a fallback an old panel browser keeps.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

import { scanDisplayBundle, viewportUnitsWithoutFallback } from "./check-display-bundle.ts";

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
    "app.html": `<script type="module" src="/assets/app-G.js"></script><link rel="stylesheet" crossorigin href="/assets/styles-C.css">`,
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

  for (const [what, spelling] of [
    ["the ( as \\x28", 'new RegExp("\\x28?<=a)b")'],
    ["the ( as \\u0028", 'new RegExp("\\u0028?<!a)b")'],
    ["the ? as \\u{3f}", 'new RegExp("(\\u{3f}<=a)b")'],
    ["the = as \\x3d", 'new RegExp("(?<\\x3da)b")'],
  ] as const) {
    it(`finds one with ${what}`, () => {
      const scan = scanDisplayBundle(displayBuild("assets/styles-B.js", `var C=${spelling};`));
      assert.equal(scan.findings.length, 1);
    });
  }

  for (const [what, ref] of [
    ["an import with a version query", 'import("./late-J.js?v=1");'],
    ["a static import with a hash", 'import{z}from"./late-J.js#x";'],
    ["new URL(name, import.meta.url)", 'new Worker(new URL("late-J.js",import.meta.url),{type:"module"});'],
    ["new URL with a ./ name and a query", "new Worker(new URL(`./late-J.js?v=2`,import.meta.url));"],
    ["an asset URL with a query", 'new SharedWorker(new URL("/assets/late-J.js?v=1",""+import.meta.url));'],
  ] as const) {
    it(`follows a chunk named by ${what}`, () => {
      const dir = displayBuild("assets/main-A.js", ref);
      fs.writeFileSync(path.join(dir, "assets", "late-J.js"), "const r=/(?<=a)b/;");
      const scan = scanDisplayBundle(dir);
      assert.deepEqual(scan.errors, []);
      assert.deepEqual(scan.findings.map((f) => f.file), ["assets/late-J.js"]);
      assert.ok(scan.chunks.includes("assets/late-J.js"));
    });

    it(`fails rather than passes when the chunk named by ${what} is not in the build`, () => {
      const scan = scanDisplayBundle(displayBuild("assets/main-A.js", ref));
      assert.deepEqual(scan.errors, ["assets/main-A.js loads assets/late-J.js, which is not in the build"]);
    });
  }

  it("does not follow a new URL that is not relative to the chunk (a page URL)", () => {
    const scan = scanDisplayBundle(displayBuild("assets/main-A.js", 'new URL("late-J.js",location.href);'));
    assert.deepEqual(scan.errors, []);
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
    fs.writeFileSync(path.join(dir, "index.html"), `<html><link rel="stylesheet" href="/assets/styles-C.css"><script>1</script></html>`);
    assert.deepEqual(scanDisplayBundle(dir).errors, ["index.html loads no script, so there is nothing to check"]);
  });

  it("fails when a page links no stylesheet, or one that is not there", () => {
    const dir = displayBuild("assets/main-A.js", "");
    fs.writeFileSync(path.join(dir, "index.html"), PAGE.replace(/<link rel="stylesheet"[^>]*>/, ""));
    assert.deepEqual(scanDisplayBundle(dir).errors, ["index.html links no stylesheet, so there is nothing to check"]);
    fs.writeFileSync(path.join(dir, "index.html"), PAGE);
    fs.rmSync(path.join(dir, "assets", "styles-C.css"));
    // Both pages link the one sheet; it is read, and missed, once.
    assert.deepEqual(scanDisplayBundle(dir).errors, ["app.html links assets/styles-C.css, which is not in the build"]);
  });

  it("fails when a chunk imports one that is not there", () => {
    const dir = displayBuild("assets/main-A.js", "");
    fs.rmSync(path.join(dir, "assets", "vendor-F.js"));
    assert.deepEqual(scanDisplayBundle(dir).errors, ["assets/hls-D.js loads assets/vendor-F.js, which is not in the build"]);
  });

  // What the minifier wrote for `height: 100vh; height: 100dvh` in one rule: the fallback was gone.
  it("finds a viewport height whose fallback the minifier dropped, in the stylesheet the pages link", () => {
    const scan = scanDisplayBundle(displayBuild("assets/styles-C.css", ".su-h-viewport{height:100dvh}"));
    assert.deepEqual(scan.viewportUnits, [{ file: "assets/styles-C.css", snippet: ".su-h-viewport{height:100dvh}" }]);
  });

  it("finds one in a page's inline style", () => {
    const dir = displayBuild("assets/main-A.js", "");
    fs.writeFileSync(path.join(dir, "index.html"), PAGE.replace("</head>", "<style>html,body{margin:0;height:100dvh}</style></head>"));
    assert.deepEqual(scanDisplayBundle(dir).viewportUnits.map((f) => f.file), ["index.html inline style"]);
  });

  for (const [what, css] of [
    ["a declaration of the same property before it in the rule", ".a{height:100vh;height:100dvh}"],
    ["an @supports naming the unit", ".a{height:100vh}@supports (height:100dvh){.a{height:100dvh}}"],
    ["an @supports inside a media query", "@media (width>=64rem){.a{max-height:calc(100vh - 6.5rem)}@supports (height:100dvh){.a{max-height:calc(100dvh - 6.5rem)}}}"],
    ["an @supports naming the small viewport", "@supports (height:100svh){.a{width:min(100%, calc((100svh - 4.25rem) * var(--x)))}}"],
  ] as const) {
    it(`takes ${what} as a fallback`, () => {
      assert.deepEqual(viewportUnitsWithoutFallback("x.css", css), []);
    });
  }

  for (const [what, css] of [
    ["a small viewport unit", ".a{width:calc(100svh - 4rem)}"],
    ["a large viewport unit", ".a{min-height:100lvh}"],
    ["a fallback of another property", ".a{min-height:100vh;height:100dvh}"],
    ["a fallback in another rule", ".b{height:100vh}.a{height:100dvh}"],
    ["an @supports about something else", "@supports (display:grid){.a{height:100dvh}}"],
  ] as const) {
    it(`does not take ${what} as having one`, () => {
      assert.equal(viewportUnitsWithoutFallback("x.css", css).length, 1);
    });
  }

  it("does not read a viewport unit in a string or a comment as a declaration", () => {
    assert.deepEqual(viewportUnitsWithoutFallback("x.css", `/* height:100dvh; */.a{content:"100dvh;"}`), []);
  });
});
