// A small Companion export that holds every shape the export walk branches on, so one
// golden parse pins the whole of parseButtons and parsePages: a style chain, a cycle,
// a reference to a reference, 3.x flat style, nested actions, an out-of-grid key and an
// unnumbered page. The golden is fixtures/companion-export-walk.golden.json.

const layer = (type: string, extra: Record<string, unknown> = {}) => ({ type, enabled: { value: true }, ...extra });
const text = (value: string, extra: Record<string, unknown> = {}) => layer("text", { text: { value }, ...extra });
const action = (connectionId: string, definitionId: string, id: string, extra: Record<string, unknown> = {}) => ({
  type: "action", id, connectionId, definitionId, options: {}, ...extra,
});
const withActions = (...actions: unknown[]) => ({ steps: { "0": { action_sets: { down: actions, up: [] } } } });
const styleFrom = (page: number, row: number, col: number) => ({
  type: "feedback", id: `fb-${page}-${row}-${col}`, connectionId: "internal", definitionId: "bank_style",
  options: { location: { isExpression: false, value: `${page}/${row}/${col}` } },
});
const button = (style: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ type: "button", style, ...extra });

export function companionExportWalkFixture(): Record<string, unknown> {
  return {
    companionBuild: "5.0.3+walk",
    instances: {
      "c-lights": { label: "Lights", moduleId: "tplink-kasasmartplug" },
      "c-old": { label: "Old", instance_type: "generic-tcp-udp" },
    },
    pages: {
      "1": {
        id: "page-one",
        name: "  Walk   One ",
        controls: {
          "0": {
            "0": button(
              {
                layers: [
                  text("disabled", { enabled: { value: false }, color: { value: 0x111111 } }),
                  layer("box", { color: { value: 0x2e6691 } }),
                  text("Hi\\nthere $(custom:x)", { color: { value: 0xf4f0ec }, fontsize: { value: 50 }, halign: { value: "left" }, valign: { value: "bottom" } }),
                  layer("image", { base64Image: { value: "data:image/png;base64,AAAA" } }),
                ],
              },
              {
                ...withActions(
                  action("c-lights", "toggle", "a-toggle"),
                  action("internal", "logic_if", "a-if", { children: { actions: [action("c-old", "send", "a-nested")], else_actions: [{ type: "feedback", id: "fb-not-action" }] } }),
                ),
                feedbacks: [{ id: "f1", connectionId: "c-lights", definitionId: "powerState" }],
              },
            ),
            "1": button({ layers: [] }, { feedbacks: [styleFrom(1, 0, 2)] }),
            "2": button({ layers: [] }, { feedbacks: [styleFrom(1, 0, 3)] }),
            "3": button({ layers: [layer("box", { color: { value: 0x112233 } }), text("Chain End", { color: { isExpression: true, value: "$(x)" } })] }, withActions(action("c-lights", "on", "a-on"))),
            "4": button({ layers: [text("Dead Style")] }, { feedbacks: [styleFrom(9, 9, 9)] }),
            "5": button({ layers: [text("Skipped Style")] }, { feedbacks: [{ ...styleFrom(1, 0, 3), disabled: true }] }),
          },
          "1": {
            "0": button({ layers: [text("Cycle A")] }, { feedbacks: [styleFrom(1, 1, 1)] }),
            "1": button({ layers: [] }, { feedbacks: [styleFrom(1, 1, 0)] }),
            "2": button({ layers: [] }), // nothing to say, nothing to do: unlisted
            "3": button({ layers: [] }, withActions(action("c-old", "send", "a-quiet"))), // listed by what it drives
          },
          "2": {
            "0": { type: "button-reference", options: { location: { value: "1/0/0" } } },
            "1": { type: "button-reference", options: { location: { value: "1/2/0" } } },
            "2": { type: "button-reference", options: { location: { isExpression: true, value: "$(x)" } } },
            "3": { type: "button-reference", options: { location: { value: "1/3/0" } } },
            "4": { type: "button-reference", options: { location: { value: "1/1/2" } } },
          },
          "3": {
            "0": { type: "pagenum" },
            "1": {
              type: "button",
              style: { text: "Legacy ON", size: "18", alignment: "left:top", bgcolor: 0x010203, color: 0x040506 },
              steps: { "0": { action_sets: { down: [{ id: "a-legacy", instance: "c-old", definitionId: "send" }] } } },
            },
          },
          "99": { "0": button({ layers: [text("Out Of Grid Row")] }) },
          x: { "0": button({ layers: [text("Bad Row Key")] }) },
        },
      },
      "2": {
        id: "page-two",
        controls: { "0": { "0": button({ layers: [text("Lights OFF")] }, withActions(action("c-lights", "off", "a-off"))), y: button({ layers: [text("Bad Col Key")] }) } },
      },
      foo: { name: "Not A Number", controls: { "0": { "0": button({ layers: [text("Dropped")] }) } } },
    },
  };
}

/** The same shape with pages as an array, which an older or hand-built export uses. */
export function companionExportWalkArrayFixture(): Record<string, unknown> {
  const doc = companionExportWalkFixture();
  const pages = doc.pages as Record<string, unknown>;
  return { ...doc, pages: [pages["1"], null, pages["2"]] };
}
