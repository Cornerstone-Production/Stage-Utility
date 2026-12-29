// pco-hang.ts — loaded before server.ts by bootServer's `preload`: Planning Center takes
// every request and answers none until the server is told to stop, when each fails, and
// nothing is asked of the real one.

import { pcoHttp } from "../pco-http.js";
import { stubPcoRequest } from "./pco-request.js";

stubPcoRequest(
  pcoHttp,
  () =>
    new Promise((_, reject) =>
      // The stop itself begins on a timer (shutdown.ts), and these fail just after it has.
      process.once("SIGTERM", () => setTimeout(() => setImmediate(() => reject(new Error("Planning Center closed the connection"))))),
    ),
);
