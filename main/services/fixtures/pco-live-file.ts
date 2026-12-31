// pco-live-file.ts — loaded before server.ts by bootServer's `preload`: a Planning Center
// with one plan (100/200), its items and what is live taken from the JSON file named by
// PCO_LIVE_FILE, read again on every request so a test can move Live while no server runs.

import { readFileSync } from "node:fs";
import { pcoHttp } from "../pco-http.js";
import { jsonApi, stubPcoRequest } from "./pco-request.js";

export interface PcoLiveFile {
  /** When the plan's one service starts. */
  serviceAt: string;
  items: { id: string; title: string }[];
  /** The item on air and when it went live. */
  on: string;
  since: string;
}

stubPcoRequest(pcoHttp, (url) => {
  const { serviceAt, items, on, since } = JSON.parse(readFileSync(process.env.PCO_LIVE_FILE!, "utf8")) as PcoLiveFile;
  const path = new URL(url).pathname;
  const plan = { type: "Plan", id: "200", attributes: { title: "Plan", sort_date: serviceAt } };
  if (path.endsWith("/service_types")) return jsonApi([{ type: "ServiceType", id: "100", attributes: { name: "Sunday" } }]);
  if (path.endsWith("/plans")) return jsonApi([plan]);
  if (path.endsWith("/plans/200")) return { data: plan };
  if (path.endsWith("/plan_times")) return jsonApi([{ type: "PlanTime", id: "300", attributes: { time_type: "service", name: null, starts_at: serviceAt, ends_at: null } }]);
  if (path.endsWith("/items")) {
    return jsonApi(items.map((i, n) => ({ type: "Item", id: i.id, attributes: { title: i.title, item_type: "item", length: 300, sequence: n + 1 }, relationships: {} })));
  }
  if (path.endsWith("/live")) {
    const time = { type: "ItemTime", id: "400", attributes: { live_start_at: since, length_offset: 0 }, relationships: { item: { data: { type: "Item", id: on } } } };
    return { data: { type: "Live", id: "200", attributes: {}, relationships: { current_item_time: { data: { type: "ItemTime", id: "400" } } } }, included: [time] };
  }
  return jsonApi([]);
});
