// pco-down.ts — loaded before server.ts by bootServer's `preload`: Planning Center
// answers nothing, and nothing is asked of the real one.

import { pcoHttp } from "../pco-http.js";
import { stubPcoRequest } from "./pco-request.js";

stubPcoRequest(pcoHttp, () => {
  throw new Error("Planning Center is down");
});
