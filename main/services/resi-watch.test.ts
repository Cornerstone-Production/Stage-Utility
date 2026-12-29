import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parseWatch, watchedEncoders } from "./resi-watch.js";

const encoder = (id: string, name = "", site = "") => ({ kind: "encoder" as const, id, name, site });
const decoder = (id: string) => ({ kind: "decoder" as const, id, name: "", site: "" });
const rows = [{ uuid: "a" }, { uuid: "b" }, { uuid: "c" }];
const ids = (config: Record<string, unknown>) => watchedEncoders(rows, parseWatch(config)).map((w) => w.id);

describe("an install from before Devices to watch", () => {
  test("blank, or never set, watches every encoder and no decoder", () => {
    for (const config of [{}, { encoderIds: "" }, { encoderIds: " , " }]) {
      assert.deepEqual(parseWatch(config), { encoderMode: "all", devices: [] });
      assert.deepEqual(ids(config), ["a", "b", "c"]);
    }
  });

  test("ids separated by commas or spaces are that selection, one Resi does not list included", () => {
    assert.deepEqual(ids({ encoderIds: "c, a\ngone, c" }), ["c", "a", "gone"]);
  });
});

describe("a saved watch list", () => {
  test("wins over the old field", () => {
    assert.deepEqual(ids({ encoderIds: "a", devices: { encoderMode: "selected", devices: [encoder("b")] } }), ["b"]);
  });

  test("an empty selection watches nothing", () => {
    assert.deepEqual(ids({ encoderIds: "a", devices: { encoderMode: "selected", devices: [] } }), []);
  });

  test("all encoders: a named one keeps its name, and one named but gone is not shown", () => {
    const watch = parseWatch({ devices: { encoderMode: "all", devices: [encoder("b", "Slate", "Larkspur Hall"), encoder("gone", "Old")] } });
    const got = watchedEncoders(rows, watch);
    assert.deepEqual(got.map((w) => [w.id, w.name, w.site]), [["a", "", ""], ["b", "Slate", "Larkspur Hall"], ["c", "", ""]]);
  });

  test("entries that are not a device are dropped, a repeat keeps the first, and names are fitted to a line", () => {
    const devices = [null, 4, { kind: "camera", id: "x" }, { kind: "encoder", id: "" }, encoder("a", "One\nline"), encoder("a", "Second"), decoder("a")];
    assert.deepEqual(parseWatch({ devices: { encoderMode: "selected", devices } }).devices, [encoder("a", "One line"), decoder("a")]);
  });

  test("a list that is not one reads as the old field does", () => {
    for (const devices of ["text", [], null, 4]) assert.deepEqual(parseWatch({ devices, encoderIds: "a" }).devices, [encoder("a")]);
  });
});
