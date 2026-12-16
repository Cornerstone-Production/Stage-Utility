// The server's static files, through its real request handler on a real socket.
//
// remote-server-branded-html.test.ts holds the app name on the three documents.
// This holds what a browser is told about every file: its type, whether it may
// be cached, whether it is compressed, and what an unknown path or a missing
// build answers. Written before sendStatic, tryServeStatic and the control-page
// fallback left remote-server.ts, and driven only through the socket so it holds
// wherever they live.
//
// The build directory is a temp install, so the files are the test's own and the
// answers do not depend on whether this checkout has been built.

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { after, before, test } from "node:test";
import * as zlib from "node:zlib";

import { serveOnSocket, type SocketServer } from "./fixtures/socket-server.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const dataDir = tempDataDir("stage-static-files-", { home: true });
const root = path.join(dataDir, "install");
const build = path.join(root, "build", "renderer");
mkdirSync(path.join(build, "assets"), { recursive: true });
writeFileSync(path.join(root, "package.json"), "{}");
process.env.STAGE_UTILITY_ROOT = root;

const BIG_JS = `export const x = "${"a".repeat(4000)}";\n`;
const put = (rel: string, body: string | Buffer) => writeFileSync(path.join(build, rel), body);
put("assets/app-abc123.js", BIG_JS);
put("assets/small-abc123.js", "export const y = 1;\n");
put("site.webmanifest", JSON.stringify({ name: "x", pad: "b".repeat(2000) }));
put("icon.png", Buffer.from([0x89, 0x50, 0x4e, 0x47]));
put("data.bin", Buffer.from([1, 2, 3]));
put("style.css", `body{margin:0}${" ".repeat(2000)}`);

const { RemoteServer } = await import("./remote-server.js");

let server: SocketServer;
before(async () => {
  server = await serveOnSocket(new RemoteServer().handle);
});
after(async () => {
  await server.close();
});

const get = (pathname: string, acceptEncoding?: string) =>
  server.send("GET", pathname, { headers: acceptEncoding ? { "Accept-Encoding": acceptEncoding } : {} });

test("a fingerprinted asset is cached for a year, and compressed when it is big and the client takes gzip", async () => {
  const r = await server.send("GET", "/assets/app-abc123.js", { headers: { "Accept-Encoding": "gzip, deflate" } });
  assert.equal(r.status, 200);
  assert.equal(r.headers["content-type"], "application/javascript");
  assert.equal(r.headers["cache-control"], "public, max-age=31536000, immutable");
  assert.equal(r.headers["vary"], "Accept-Encoding");
  assert.equal(r.headers["content-encoding"], "gzip");
  assert.equal(r.headers["x-content-type-options"], "nosniff");
});

test("the same asset is sent whole to a client that does not take gzip, and a small one is never compressed", async () => {
  const plain = await get("/assets/app-abc123.js");
  assert.equal(plain.headers["content-encoding"], undefined);
  assert.equal(plain.body, BIG_JS);
  const small = await get("/assets/small-abc123.js", "gzip");
  assert.equal(small.headers["content-encoding"], undefined, "under 1 KiB is not worth compressing");
  assert.equal(small.body, "export const y = 1;\n");
});

test("what is compressed is the file: a gunzipped answer is the original bytes", async () => {
  const chunks = await new Promise<Buffer>((resolve, reject) => {
    // Raw bytes, which server.send would decode as text.
    import("node:http").then(({ get: httpGet }) => {
      httpGet({ host: "127.0.0.1", port: server.port, path: "/assets/app-abc123.js", headers: { "Accept-Encoding": "gzip" } }, (res) => {
        const parts: Buffer[] = [];
        res.on("data", (c: Buffer) => parts.push(c));
        res.on("end", () => resolve(Buffer.concat(parts)));
      }).on("error", reject);
    }, reject);
  });
  assert.equal(zlib.gunzipSync(chunks).toString("utf8"), BIG_JS);
});

test("a file that is not fingerprinted is revalidated, with the type its extension names", async () => {
  const expected: [string, string][] = [
    ["/site.webmanifest", "application/manifest+json"],
    ["/icon.png", "image/png"],
    ["/data.bin", "application/octet-stream"],
    ["/style.css", "text/css"],
  ];
  for (const [pathname, type] of expected) {
    const r = await get(pathname);
    assert.equal(r.status, 200, pathname);
    assert.equal(r.headers["content-type"], type, pathname);
    assert.equal(r.headers["cache-control"], "no-cache", pathname);
  }
  const manifest = await get("/site.webmanifest", "gzip");
  assert.equal(manifest.headers["content-encoding"], "gzip", "a big enough .webmanifest is compressed too");
  const png = await get("/icon.png", "gzip");
  assert.equal(png.headers["content-encoding"], undefined, "a png is not on the compressible list");
});

test("a missing file with an extension is the JSON 404 every other unknown path gets", async () => {
  const r = await get("/assets/missing-abc123.js");
  assert.equal(r.status, 404);
  assert.equal(r.headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(r.body), { error: "Not found: GET /assets/missing-abc123.js" });
});

test("a path with no extension and no built index is not the kiosk shell, and / says the control page is missing", async () => {
  const unknown = await get("/display-9");
  assert.equal(unknown.status, 404);
  const home = await get("/");
  assert.equal(home.status, 404);
  assert.equal(home.body, "Control page not found");
  assert.equal(home.headers["content-type"], undefined);
});

test("with no built index, / falls back to the control page when one is installed, as it is, uncached", async () => {
  writeFileSync(path.join(root, "control.html"), "<html>control</html>");
  const r = await get("/");
  assert.equal(r.status, 200);
  assert.equal(r.headers["content-type"], "text/html; charset=utf-8");
  assert.equal(r.headers["cache-control"], undefined);
  assert.equal(r.body, "<html>control</html>");
});

test("an HTML document is stamped with the version it was built at, and the extensionless path falls back to the kiosk shell", async () => {
  put("index.html", "<html><head><title>Kiosk</title></head><body>k</body></html>");
  const doc = await get("/index.html");
  assert.equal(doc.status, 200);
  assert.equal(doc.headers["content-type"], "text/html; charset=utf-8");
  assert.equal(doc.headers["cache-control"], "no-cache");
  assert.match(doc.body, /<script>window\.__APP_VERSION__="[^"]+"<\/script><\/head>/);
  const fallback = await get("/display-9");
  assert.equal(fallback.status, 200);
  assert.equal(fallback.headers["content-type"], "text/html; charset=utf-8");
  assert.equal(fallback.headers["cache-control"], "no-cache");
  assert.match(fallback.body, /<body>k<\/body>/, "the kiosk shell");
});

test("a path the API owns is never answered by the static build", async () => {
  const r = await get("/api/not-a-route");
  assert.equal(r.status, 404);
  assert.equal(r.headers["content-type"], "application/json");
});
