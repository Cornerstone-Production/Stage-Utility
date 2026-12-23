// throwing-start.ts — loaded before server.ts by bootServer's `preload`: the OSC
// manager's start throws, as a bug in it would, with a newline in its message
// to show the line it is said on cannot forge another.

import { oscManager } from "../osc-manager.js";

oscManager.init = async () => {
  throw new Error("boom\n[osc] forged line");
};
