// What the restore routes pass on about the credentials a restore cleared.
//
// apply() and recall() fill `credentialsCleared`; the import and recall routes
// are what carry it to the reply. A route that stopped handing its report to
// restartResponse would answer a restore that cleared OBS's password without
// naming it, and the operator would find out on Sunday. restore-credentials.test.ts
// covers what apply() fills; this covers the wire.
//
// Driven through the real request handler, with apply() and recall() stubbed to
// fill the report and land nothing. A landed restore arms exitForRestart's
// process.exit, so process.exit is a recorder for this whole file: restored any
// earlier, the armed exit would end the runner, and every later test with it.

import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

import { serveOnSocket, type SocketServer } from "./fixtures/socket-server.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-restore-credentials-route-", { home: true });

const { RemoteServer } = await import("./remote-server.js");
const { configSnapshot } = await import("./config-snapshot.js");
type RestoreOptions = import("./config-snapshot.js").RestoreOptions;
type ClearedCredential = import("./restore-credentials.js").ClearedCredential;
// The controller listens for the account; imported for that.
await import("./stage-controller.js");
const { pcoHttp } = await import("./pco-http.js");
pcoHttp.configure(null, null);

/** One of each reason, as apply() leaves them. */
const CLEARED: ClearedCredential[] = [
  { name: "OBS Studio", reason: "unreadable" },
  { name: 'video feed "Lobby"', reason: "moved" },
  { name: 'Sennheiser Spectera connection "Base"', reason: "certificate" },
];

let server: SocketServer;
const realApply = configSnapshot.apply;
const realRecall = configSnapshot.recall;
const exits: unknown[] = [];

before(async () => {
  process.exit = ((code?: number) => {
    exits.push(code);
  }) as typeof process.exit;
  const fill = async (_what: unknown, opts?: RestoreOptions) => {
    opts?.credentialsCleared?.push(...CLEARED);
    return ["settings.json"];
  };
  (configSnapshot as unknown as Record<string, unknown>).apply = fill;
  (configSnapshot as unknown as Record<string, unknown>).recall = fill;
  server = await serveOnSocket(new RemoteServer().handle);
});

after(async () => {
  (configSnapshot as unknown as Record<string, unknown>).apply = realApply;
  (configSnapshot as unknown as Record<string, unknown>).recall = realRecall;
  await server.close();
});

const post = (pathname: string, body: unknown) =>
  server.send("POST", pathname, { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

describe("the routes carry the credentials a restore cleared to the reply", () => {
  for (const [label, pathname, body] of [
    ["POST /api/config/import", "/api/config/import", { bundle: { kind: "stage-utility-config", version: 1, files: {} } }],
    ["POST /api/config/snapshots/:id/recall", "/api/config/snapshots/snap-1/recall", {}],
  ] as const) {
    test(label, async () => {
      const r = await post(pathname, body);
      assert.equal(r.status, 200, r.body);
      const answer = JSON.parse(r.body) as { restarting?: boolean; credentialsCleared?: unknown };
      assert.equal(answer.restarting, true);
      assert.deepEqual(answer.credentialsCleared, CLEARED, `${label} dropped the cleared credentials: ${r.body}`);
    });
  }
});
