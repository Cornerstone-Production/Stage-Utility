// A refusal the stage plot routes answer names no file on the server. A background that
// cannot be converted is refused with the failure's own words ("could not convert the
// background: EACCES ... '/path'"), and answer() is what writes it to the client.
// answer() is driven directly because the failing conversion cannot be made to carry a
// path from outside: sharp's own messages name none.

import assert from "node:assert/strict";
import { it } from "node:test";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("stage-plots-refused-", { home: true });

const { Refused, answer } = await import("./stageplots-routes.js");

it("answers a refusal without the path its text carried", () => {
  let status = 0;
  let body = "";
  const res = {
    headersSent: false,
    setHeader() {},
    writeHead(s: number) {
      status = s;
    },
    end(b: string) {
      body = b;
    },
  };
  answer(res as never, new Refused(400, "could not convert the background: EACCES: permission denied, open '/home/pi/.stage-utility/plots/a.png'", { code: "x" }));
  assert.equal(status, 400);
  assert.ok(!body.includes("/home/pi"), `the refusal names a path: ${body}`);
  assert.match(body, /could not convert the background/);
  assert.match(body, /"code":"x"/, "the refusal's own fields were lost");
});
