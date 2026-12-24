// What the operator is told when a change was made but a board could not be
// read (a reply's `unreadBoards`): one sentence per thing the boards show
// instead, each true for that case. public/control.html writes the same
// sentences out by hand; the last test holds it to these.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

import { unreadBoardsSentence } from "./report-failure.js";

const board = (name: string, shows: "saved" | "kept" | "nothing") => ({ name, shows });

describe("unreadBoardsSentence", () => {
  it("says nothing when every board was read", () => {
    assert.equal(unreadBoardsSentence(undefined), null);
    assert.equal(unreadBoardsSentence([]), null);
  });

  it("says, for each case, what the board shows instead", () => {
    assert.equal(unreadBoardsSentence([board("Left", "saved")]), '"Left" could not be read back, so it shows the layout this change left it with.');
    assert.equal(unreadBoardsSentence([board("Left", "kept")]), '"Left" could not be read again, so it keeps the layout it had.');
    assert.equal(unreadBoardsSentence([board("Left", "nothing")]), '"Left" could not be read, so it shows nothing until it is read again.');
  });

  it("names several boards of one case in one sentence, and the cases in turn", () => {
    assert.equal(
      unreadBoardsSentence([board("A", "nothing"), board("B", "saved"), board("C", "nothing"), board("D", "kept")]),
      '"B" could not be read back, so it shows the layout this change left it with. ' +
        '"D" could not be read again, so it keeps the layout it had. ' +
        '"A", "C" could not be read, so they show nothing until they are read again.',
    );
    assert.equal(
      unreadBoardsSentence([board("A", "saved"), board("B", "saved")]),
      '"A", "B" could not be read back, so they show the layouts this change left them with.',
    );
    assert.equal(unreadBoardsSentence([board("A", "kept"), board("B", "kept")]), '"A", "B" could not be read again, so they keep the layouts they had.');
  });

  it("public/control.html carries the same sentences", () => {
    const html = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../public/control.html"), "utf8");
    for (const part of [
      "could not be read back, so ",
      "it shows the layout this change left it",
      "they show the layouts this change left them",
      "could not be read again, so ",
      "it keeps the layout it",
      "they keep the layouts they",
      "could not be read, so ",
      "it shows nothing until it is",
      "they show nothing until they are",
    ]) {
      assert.ok(html.includes(part), `control.html does not say "${part}"`);
    }
  });
});
